import type { InstanceSnapshot, ModelRefreshResult, ProviderSnapshotsEvent } from '../../shared/harness/status'
import type {
  AddInstanceInput,
  AddPreview,
  BinaryFingerprint,
  BindPolicy,
  CustomModel,
  Enforceability,
  ExecutionBinding,
  HarnessCaps,
  HarnessDriverKind,
  HarnessError,
  InstanceConfigPatch,
  InstanceModel,
  ModelPrefsPatch,
  ProviderAddOption,
  ProviderOperationEvent,
  ProviderOperationStarted,
  ProviderScope,
  ProviderSelection,
  RegistryAgentView,
  RemoveInstallResult,
  RunPolicy,
  RuntimeFacts,
  SignInResponse,
  TurnOrigin
} from '../../shared/harness/types'
import type { NeutralTool } from '../../shared/harness/tools'
import type { CliProviderConfigPatch } from '../../shared/providerAuth'
import type { ModelOverride } from '../../shared/providerInstances'
import type { McpRelayRuntime, SkillsRegistrySnapshot } from '../../shared/integrations'
import type { AgentAccessLevel, LlmProviderOption, TitleListing, TitleListingEntry, TitleListingSaved, TitleModelListing } from '../../shared/settings'
import type { ChatImageAttachment, ChatMode } from '../../shared/types'
import { findListedModel, modelChoiceOf } from '../../shared/modelChoice'
import { parseThinkingSuffixFromModelId } from '../../shared/modelVariants'
import { agentModelId, upgradeSelection, type ModelPick } from '../../shared/modelSelection'
import type { LoginSession } from '../providers/LoginSession'
import type { ProviderInstanceService } from './instanceMap'
import type { AdapterHost, TurnBridge, TurnControl, TurnInput, TurnResult, TurnSink } from './adapter'
import { mcpAttachable, type ChildPreflight, type ChildPreflightContext, type SubagentRefusal } from '../run/policy/featureGates'
import type { McpAttachmentProvider } from '../run/mcp/MousseMcpServer'
import type { TurnSettlement } from '../run/mcp/McpCredentials'
import type { ProviderRef } from '../run/types'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { INSTALL_OWNER_LABELS, type InstanceBinary, type InstanceConfigView, type NextStep, type PromptCacheHour, type RollbackOffer, type UpdateAffordance } from '../../shared/harness/status'
import { acceptsMove, foldedInto, foldedTarget, type MoveResult } from '../../shared/harness/move'
import { harnessAppError, onRetiredBareRoute, type HarnessErrorCode, type ModelPrefs, type SignInPrompt } from '../../shared/harness/types'
import type { ProviderLoginEvent, ProviderUsage, UseLimitResetResponse, UsageProxyKeyResult } from '../../shared/providerAuth'
import {
  currentDefaultName,
  legacyProviderForInstance,
  nextEntryName,
  piProviderIdOf,
  PROVIDER_INSTANCE_ERROR_CODES,
  type ProviderInstanceConfig
} from '../../shared/providerInstances'
import type { UserQuestionService } from '../orchestrator/UserQuestionService'
import { LoginSession as LoginSessionImpl } from '../providers/LoginSession'
import { fail } from '../run/db/RunStoreError'
import { hidesModel, modelsWithPrefs, ModelNamesService, ModelPrefsService, visibleProviderOption, type ModelNamesStore, type ModelPrefsStore } from './catalog'
import { compareVersions, isPackageOwner, methodLabelOf, privateHomeRule, type AuthReading, type DriverRuntime, type DriverSettingsFile, type GeneratedImage, type HarnessDriver, type ImageModelFacts, type ImageRequestSpec, type RetiredPrompt, type InstallProgress, type InstanceConfig, type LiveProcessHost, type NativeCompactRequest, type NamingOrigin, type OneShotTask } from './driver'
import { DEFAULT_HOME_ID, findOnPath, instanceEnv, ownedLaunchEnv, reservedEnvName, reservedLaunchKeys, windowsCliFolders, type InstanceEnv } from './env'
import { SettingsFileError } from './settingsFileIo'
import type { SetVendorSettingInput, VendorSettingsView } from '../../shared/harness/vendorSettings'
import type { CodexModelRoute, ModelRouteView, SetModelRouteInput } from '../../shared/harness/modelRoute'
import { addedInstanceId, defaultInstanceId, InstanceCounterStore, instanceStateDir, isBuiltInInstance } from './instances'
import { removeOwnedEntry } from '../data/removeOwnedEntry'
import { LatestVersionCache, type LatestVersionSource } from './latest'
import { RuntimeFactsStore } from './facts'
import { questionsPrompter, refusingPrompter } from './acp/permissions'
import { admit, isPlan, opOfTask, routeFactsText, type AdmissionEntry, type AdmissionView, type NotAdmitted, type OneShotBinding, type OneShotIdentity, type OneShotPlan } from './oneShot/admission'
import { executableKey, ONE_SHOT_INACTIVITY_MS, runPlan } from './oneShot/runner'
import { boundOneShotImages, type OneShotOp, type OneShotTransport } from './oneShot/route'
import { countPriorTranscriptImages, ImageDeliveryCache, prepareImagesForDelivery } from './imageDelivery'
import { checkPermissionMode, checkPolicy, type CheckPolicyOptions, freezePolicy, hasSpendLimit, mapNeutralTools, permissionModeRefusal, policyDigest, purposeAllowed, toolControlLevel } from './policy'
import { budgetLimitsOf, RunCounterBook, type CounterScope, type SpendScope } from './budget'
import { definitionAuthorityDigest, type DefinitionAuthority } from '../agentDefinitions/definitionGate'
import {
  effectivePermissionMode,
  normalizePermissionMode,
  supportedPermissionModes,
  type EffectivePermissionMode,
  type PermissionLimits,
  type PermissionMode
} from '../../shared/permissionMode'
import type { BotAuthority } from '../../shared/bots/personal/authority'
import type { BotSandboxSupport } from '../bots/sandbox/BotSandboxResolver'
import { HarnessScopeStore, instanceEnabled } from './scope'
import { captureShellPath, sharedShellPath, type ShellPathResult } from './shellPath'
import { applyGraphicalSession, type GraphicalSession } from './graphicalSession'
import { packageFolder, releaseInstallFolder } from './installHolders'
import { runOwnerUpdate } from './ownerUpdate'
import { fingerprintOf, PROBE_TIMEOUTS, probeInstance, rollbackOffer, sameBinary, updateAffordance, type ProbeResult } from './status'
import { WorkedVersions } from './workedVersions'
import { interruptWithDeadline } from './supervise'
import { telemetryEnforced, telemetrySwitch, telemetryView } from './telemetry'
import {
  changedFields,
  fieldLabels,
  instanceTuple,
  MIRROR_MARKER_KEY,
  mirrorHash,
  reconcileRow,
  storedMarker,
  tupleConfig,
  unsetFields,
  type MirrorTuple
} from './vendorMirror'
import type { StoredCliConfig } from './cliConfig'


// The turn contract callers build (`TurnSpec`): app code imports these from the gateway, never
// from the adapters behind it.
export type {
  AdapterHost,
  ChildTurnPolicy,
  ProviderMetrics,
  RecoveredContext,
  ToolHost,
  TurnBridge,
  TurnControl,
  TurnInput,
  TurnResult,
  TurnSink
} from './adapter'

/**
 * The only way app code reaches agents and providers. Drivers (`./drivers/*`) sit behind it; the
 * gateway owns timeouts, capability fallbacks, scope and model prefs. Drivers never retry; runtimes
 * retry their own requests as Mousse configures them, and the gateway's own retry is the turn retry
 * when no side effect is possible. Failures are thrown
 * as `harnessAppError(...)` (`shared/harness/types.ts`) so callers and the protocol see typed codes.
 */
export interface HarnessGateway {
  readonly instances: HarnessInstances
  readonly catalog: HarnessCatalog
  /** The ACP agent registry ("More ACP agents"). */
  readonly registry: HarnessRegistry
  /**
   * The selection a caller may run, after scope (device ceiling, project narrowing) and model
   * prefs. Throws `instance_unknown`, `instance_disabled`, `model_hidden` or `model_unavailable`;
   * hidden models and disabled instances are rejected for every purpose.
   */
  resolve(selection: ProviderSelection, scope: ProviderScope, purpose: ResolvePurpose): ResolvedSelection
  /**
   * Called only by the RunEngine `turn.start` executor. Admission fails closed with
   * `policy_unenforceable` when the instance cannot enforce the binding's policy.
   */
  startTurn(spec: TurnSpec): TurnHandle
  /**
   * The run reached its final state (the `turn.start` executor marked it terminal): its count
   * record is dropped, and an attempt of it that still arrives is refused every step.
   */
  runSettled?(runId: string): void
  /**
   * One model request with no tools (a chat title, a draft): the selection is resolved like a turn's (moved and
   * retired entries), admitted from cached state (`oneShot/admission.ts`), and sent once by the runner
   * (`oneShot/runner.ts`) within its bounds. Never retried: the caller falls back or moves on.
   */
  oneShot(request: OneShotRequest): Promise<{ text: string }>
  /**
   * Whether single requests (`oneShot`) on `(instanceId, modelId)` accept inline image attachments:
   * false for text-only routes (OpenCode `/generate`), text-only Pi/Codex/custom models, ACP agents without
   * `promptCapabilities.image`, or when `images` contains only formats the transport drops (e.g. GIF on ACP/Antigravity).
   */
  supportsOneShotImages?(instanceId: string, modelId: string, images?: readonly ChatImageAttachment[]): boolean
  /**
   * Thread titles' listing per model, from cached state only (no check is started or awaited): every entry, turned
   * off and signed out ones included, each model admitted (held or best-effort) or unavailable with its reason, and
   * the saved choice with its own reason.
   */
  titleListing?(saved?: Pick<ModelOverride, 'instanceId' | 'llmProvider' | 'model' | 'effort'>): TitleListing
  /** The driver's runtime masks secret values in its tool results before keeping them (`HarnessDriver.masksToolResults`). */
  masksToolResults(driver: HarnessDriverKind | undefined): boolean
  /**
   * The models an entry can make pictures with in Mousse's own process (#1088, a bot's Images row); none for an entry
   * that is unknown, turned off, or whose runtime makes none.
   */
  imageModels?(instanceId: string): readonly ImageModelFacts[]
  /**
   * One picture on one of an entry's `imageModels` (#1088), after the checks every dispatch passes (turned on, not
   * stopped, not retired, signed in in Mousse). Throws the harness errors, or `ImageRequestError` when the provider made
   * no picture. Never retried.
   */
  generateImage?(request: ImageRequestSpec & { instanceId: string; signal?: AbortSignal }): Promise<GeneratedImage>

  // -- Run engine -------------------------------------------------------------------------------

  /** The profile's instance map: legacy `llmProvider` mapping and stored selections. */
  readonly instanceMap: ProviderInstanceService
  /**
   * `resolve` for a stored selection (`ModelOverride`, possibly naming only a legacy
   * `llmProvider`). Throws the instance errors (`provider_instance_unknown`/`_disabled`) the run
   * engine has always reported, `instance_disabled` for a project that turned the instance off,
   * and `model_hidden`. `allowDisabled` serves stopping or reading work already running. A blank
   * selection (no instance, no provider) fails with `no_model_selected`: callers pass the profile's
   * default when nothing is chosen, so blank means there is no default either.
   */
  resolveStored(selection: Pick<ModelOverride, 'instanceId' | 'llmProvider' | 'model' | 'effort'>, options: ResolveStoredOptions): ResolvedTurnSelection
  /**
   * The immutable binding of one attempt, from a resolved selection and the current counters. A
   * runtime with native sessions has its account read first (bounded; concurrent reads share one),
   * so a sign-in changed in a terminal since the last turn moves the account generation on before
   * the binding records it. That reading serves the `startTurn` of this binding once; any other
   * dispatch (a stored binding: retry, recovery) reads the account again.
   *
   * `policy` is the caller's part of the binding's policy (tools, approvals, budget, authority);
   * `approvals` alone is its shorthand, and `policy.approvals` wins. The binding freezes the policy
   * and, when the caller gave one, records its digest (`ExecutionBinding.policyDigest`). Retries and
   * steers reuse the binding; a continuation binds anew.
   */
  bind(resolved: ResolvedTurnSelection, input: BindInput): Promise<ExecutionBinding>
  /**
   * The instance's own names for neutral built-in tools (PR 6 §2), for an exact allowlist; refused
   * with `policy_unenforceable` when the runtime has no tool for one of them.
   */
  nativeToolNames(instanceId: string, tools: readonly NeutralTool[]): { ok: true; names: string[] } | { ok: false; error: HarnessError & { code: 'policy_unenforceable' } }
  /**
   * The granted neutral tools a bot turn on the instance would not be offered now (`HarnessDriver.botWithheldTools`);
   * empty for an unknown instance.
   */
  botWithheldTools(instanceId: string): readonly NeutralTool[]
  /**
   * How the instance's runtime runs a bot's commands in a sandbox here (`HarnessDriver.botSandbox`), for the bot sandbox
   * resolver; undefined for an unknown instance or a runtime with no command sandbox.
   */
  botSandbox(instanceId: string): BotSandboxSupport | undefined
  /**
   * The permission mode `bind` would record for a thread asking for `requested` (the mode itself, a
   * stricter fallback with the reason, or a refusal). Reads, binds nothing; used to tell the agent
   * about a change before the turn is admitted.
   */
  previewPermissionMode(resolved: ResolvedTurnSelection, requested: PermissionMode, cwd?: string | null): EffectivePermissionMode
  /**
   * Whether the instance can enforce `policy` now (its live caps, the model's spend facts, and
   * whether its runtime holds a bot authority), as turn admission will decide: the bot editor's
   * and the bot engine's check before anything is bound.
   */
  checkPolicy(instanceId: string, policy: RunPolicy, model?: string): Enforceability
  /**
   * Whether the instance's runtime can hold a bot to `policy` (Bot Phase 1 §5.9, `BotRuntimeHold`):
   * a bot policy, a runtime that holds every call of a bot turn to its bot authority
   * (`HarnessDriver.botAuthority`), and `checkPolicy`. The bot model's candidates are filtered by it.
   */
  canHoldBot(instanceId: string, policy: RunPolicy, model?: string): Enforceability
  /**
   * Removes the "Claude for bots" entry an earlier build of Bot Phase 1 added at a bot's creation
   * (`claude:bots`, locked, under that name): bots run on the owner's own entries now. An entry the
   * owner renamed is left alone. True when one was removed.
   */
  removeRetiredBotRunner(): Promise<boolean>
  /**
   * Reads again, now, what the instance's bot checks depend on beyond its config
   * (`HarnessDriver.readPolicyFacts`: a locked Claude entry's organisation policy). The bot engine
   * awaits it before approval and dispatch; a failure leaves the entry claiming nothing.
   */
  refreshPolicyFacts(instanceId: string): Promise<void>
  /**
   * Whether the resolved instance can enforce `policy` (`checkPolicy`, with the model's own spend
   * facts), without binding or starting anything: the typed `policy_unenforceable` refusal admission
   * would raise, for callers that check a candidate before they run it (definitions, PR 4 §6).
   */
  check(resolved: ResolvedTurnSelection, policy: RunPolicy): Enforceability
  /** The selection a binding runs: a retry or recovery of a run executes its binding, never the current selection. */
  selectionOf(binding: ExecutionBinding): Pick<ModelOverride, 'instanceId' | 'llmProvider' | 'model' | 'effort'>
  /** The model's name as Mousse shows it: the instance's listing (an instance id, or a provider name), else a name it listed before, else one made from the id. */
  modelName(instanceId: string, model: string): string
  /**
   * The reasoning level a turn on a model runs at (an instance id, or a provider name): the chosen one when the
   * model offers it or lists no levels, else the default its agent reports. Undefined when neither is known.
   */
  reasoningLevel(instanceId: string, model: string, effort?: string): string | undefined
  /** The name of the agent a model runs on, as Mousse shows it (an instance id, or a provider name): Claude Code, Codex, a Pi provider's name. */
  providerName(instanceId: string): string
  /**
   * Issue #142: the instance's look at the user's own setup before a delegated child runs on it
   * (`ProviderAdapter.childPreflight`); null when nothing stands in the way. Reads, never changes.
   */
  childPreflight(instanceId: string, context: ChildPreflightContext): Promise<ChildPreflight>
  /** Stops a native session by its ref (an instance disabled since can still be stopped). */
  interrupt(ref: ProviderRef): Promise<'interrupted' | 'not_active'>
  /** A native fork of `ref` after `atTurnOrdinal`, or null when the instance cannot branch it. */
  forkSession(ref: ProviderRef, atTurnOrdinal: number, target?: { threadId: string }): Promise<ProviderRef | null>
  /**
   * The private folder the instance runs a thread with no project in (`ProviderAdapter.standaloneWorkspace`), or
   * undefined when it has none. Where Mousse records that thread's snapshots.
   */
  standaloneWorkspace?(instanceId: string, threadId: string): string | undefined
  /**
   * Removes the folders every instance keeps for `threadId` as a thread with no project (`HarnessDriver.standaloneWorkspaces`):
   * the thread was deleted for good. Throws, naming each folder left, when one could not be removed.
   */
  releaseStandaloneWorkspaces?(threadId: string): Promise<void>
  /**
   * Ends what a thread's process still runs in the background (`ProviderAdapter.stopThread`), on
   * whichever instance holds it: the thread may have switched instances since. 'stopped' when one did.
   * With `instanceId`, only that instance's process ends (a turn on another instance is left alone).
   */
  stopThread(threadId: string, instanceId?: string, waitForExit?: boolean): Promise<'stopped' | 'not_active'>
  stopNativeHelpers(instanceId: string, threadId: string, tasks: ReadonlyArray<{ callId: string; taskId?: string }>): Promise<void> | undefined
  /**
   * Stops one background task of a thread's process (`ProviderAdapter.stopBackgroundTask`) on whichever instance runs
   * it, leaving the process and its other work running. 'stopped' when one did.
   */
  stopBackgroundTask?(threadId: string, taskId: string): Promise<'stopped' | 'not_active'>
  /**
   * Stops one native helper of `hostThreadId`'s run on the instance that runs it (`ProviderAdapter.stopNativeHelper`).
   * `unsupported`: that instance's runtime cannot stop a single helper.
   */
  stopNativeHelper?(instanceId: string, hostThreadId: string, agentId: string): Promise<'stopped' | 'not_active' | 'unsupported'>
  /** Whether any instance keeps a process for the thread between turns now (`ProviderAdapter.hasLiveProcess`). */
  hasLiveProcess?(threadId: string): boolean
  /** Closes the process a bot's chat keeps warm on the thread, on whichever instance holds it (`ProviderAdapter.releaseBotProcess`). */
  releaseBotProcess?(threadId: string): boolean
  /**
   * `/compact` on the instance a thread runs on: its own compaction of the thread's native session.
   * False when it has none or compacted nothing (`DriverRuntime.compactConversation`).
   */
  compactConversation(request: NativeCompactRequest): Promise<boolean>
  /**
   * Drops the thread's native session on `instanceId`, so its next turn starts a new one with the full history
   * (a runtime compaction whose result Mousse did not take).
   */
  forgetConversation(request: { threadId: string; instanceId: string }): void
  /**
   * The thread was deleted for good (issue #683): each instance it ran on forgets it and removes what its agent kept
   * of the sessions `refs` name (`DriverRuntime.forgetThread`). Throws, naming each instance, when one could not.
   */
  forgetDeletedThread?(threadId: string, refs: readonly ProviderRef[]): Promise<void>
  /** Whether an incognito chat may run on an instance of `driver` (`HarnessDriver.incognito`). */
  runsIncognito?(driver: string): boolean
  /** A turn on `instanceId` is being set up: its runtime starts what the turn will need (`DriverRuntime.warm`). */
  warm(instanceId: string, threadId?: string): void
  /** Where runtimes with live processes per thread report (every instance's, now and later). */
  setLiveHost(host: LiveProcessHost | null): void
  /** The profile's Mousse MCP server, which turn bridges attach (null: none). */
  setMcpAttachment(provider: McpAttachmentProvider | null): void
  /** The turn a thread's live process started itself and is running now, from whichever instance holds it. */
  inFlightContinuation(threadId: string): { id: string; discarded: boolean } | undefined
  /** A thread's live process still holds that turn of its own. */
  hasContinuation(threadId: string, id?: string): boolean
  /** Drops the turns of its own a thread's live process holds (only `id`, when given). */
  discardContinuations(threadId: string, id?: string): void
  /** `llmProvider` names of enabled vendor instances that are signed in (default-model fallback). */
  configuredProviderIds(): string[]
  /**
   * The model pickers' listing (`settings.getOptions().llmProviders`): one entry per enabled,
   * non-removed instance that lists models, with its model prefs applied. The first read after
   * start waits for each instance's first check (each phase has a hard deadline); later reads use
   * the cached result while a due refresh runs in the background and arrives as a snapshots event.
   */
  llmProviders(scope: ProviderScope): Promise<LlmProviderOption[]>
  /** The same listing from what is known now, without waiting (synchronous readers). */
  listedLlmProviders(scope: ProviderScope): LlmProviderOption[]
  /**
   * The instances' snapshots from what is known now: no check is started or waited for (synchronous readers such as
   * Automatic naming's index). An instance never checked has no `checkedAt`.
   */
  cachedSnapshots?(scope: ProviderScope): InstanceSnapshot[]
  /** Whether `model` of the instance is admitted for an Automatic title now (`oneShot/admission.ts`). */
  admitsOneShot?(instanceId: string, model: string): boolean
  /** `admitsOneShot` for many models of one instance, reading the instance once. */
  titleAdmitter?(instanceId: string): (model: string) => boolean
  /** Whether the instance's driver has a single-request route at all, admitted or not yet (its check may admit it). */
  hasOneShotRoute?(instanceId: string): boolean
  /** Whether the instance is on in `scope` (the device setting, narrowed by the project's); false for an unknown instance. */
  isEnabledInScope?(instanceId: string, scope: ProviderScope): boolean
  /** Stops the instances' runtimes and running operations. */
  stop(): void | Promise<void>
}

/** `HarnessGateway.bind`: the turn's mode, effort and origin, and the caller's part of its policy. */
export interface BindInput {
  mode: ChatMode
  effort?: string
  origin?: TurnOrigin
  /** Shorthand for `policy.approvals`. */
  approvals?: RunPolicy['approvals']
  /**
   * The permission mode the thread asks for (its own, narrowed by its lineage's ceiling). The
   * binding records the mode the instance can enforce: this one, the nearest stricter one, or the
   * bind is refused with `permission_mode_unenforceable`. Absent reads as the profile default.
   */
  permissionMode?: PermissionMode
  /** The turn's working directory, where project settings that limit the modes are read from. */
  cwd?: string | null
  policy?: BindPolicy
}

export interface ResolveStoredOptions {
  purpose: ResolvePurpose
  /** An agent definition's turn (checked as one by the caller). */
  definition?: boolean
  scope?: ProviderScope
  allowDisabled?: boolean
}

export interface ResolvedTurnSelection {
  instanceId: string
  /** The legacy provider name turns on the instance report (`TurnInput.llmProvider`). */
  llmProvider: string
  driver: HarnessDriverKind
  /** The model as the instance lists it; the reasoning level is `effort`. */
  model: string
  effort?: string
  /** The model's name (`modelName`). */
  name: string
  caps: HarnessCaps
  /** The driver's `compactsNearWindow`: the runtime compacts near the window, not at the Compact context size. */
  compactsNearWindow?: true
  /** The selection named an entry that moved to this instance (`config.movedTo`). */
  movedFrom?: string
  /** The model that selection named, when the agent runs another one for it (`movedModel`). */
  movedFromModel?: string
}

/**
 * Who is resolving. The same rules apply to all, except that an instance whose runtime approves
 * tools itself (`toolControl: 'uncontrolled'`) resolves only for the interactive purposes
 * (`INTERACTIVE_PURPOSES` in `policy.ts`); any other purpose, including one added later, is refused.
 */
export type ResolvePurpose =
  | 'composer'
  | 'default'
  | 'turn'
  | 'delegate_task'
  | 'definition'
  | 'workflow'
  | 'cli_model'
  | 'title'
  | 'schedule'

/** `HarnessGateway.oneShot`. */
export interface OneShotRequest {
  /** A stored selection (the title setting), with its reasoning level. */
  selection: Pick<ModelOverride, 'instanceId' | 'llmProvider' | 'model' | 'effort'>
  scope?: ProviderScope
  purpose: 'title'
  system: string
  prompt: string
  /** Inline images from the message being named; stripped when the admitted model/route does not support vision. */
  images?: readonly ChatImageAttachment[]
  /** The text is cut to this length. */
  maxChars: number
  /** Prompt-cache affinity (a thread id), hashed before it reaches the provider. */
  sessionKey?: string
  /** What the request is for (a refusal names it); absent reads as `title`. */
  task?: OneShotTask
  /** The operation, when the task does not say it (a bot's name). Absent: from `task`. */
  op?: OneShotOp
  /**
   * The thread runs on a local server's model (`OrchestratorService.localTitleModel`): only that model, and only while
   * it is loaded. Admission refuses a binding that is stale or not local, so it never becomes a cloud request.
   */
  localThread?: { resident: boolean }
  /** This request's longest wait (an Automatic candidate's share of its pass). */
  deadlineMs?: number
  namingOrigin?: NamingOrigin
  signal?: AbortSignal
}

export interface ResolvedSelection {
  selection: ProviderSelection
  driver: HarnessDriverKind
  caps: HarnessCaps
}

/**
 * Instance management behind `providers.snapshots` and `providers.instances.*`. Mutations return
 * the instance's snapshot in the scope they apply to (device unless stated) and also announce the
 * change through `subscribe`. Long operations return an operation id at once.
 */
export interface HarnessInstances {
  snapshots(scope: ProviderScope): Promise<InstanceSnapshot[]>
  refreshStaleModelsOnDesktopOpen(): void
  /**
   * The plan usage of every enabled, signed-in instance whose runtime reports any (`DriverRuntime.usage`),
   * for the usage page: keyed by the instance and named like it. An instance that cannot be read
   * says so in its own entry; one failing never fails the others. `includeSignedOut` (the usage page
   * only) also lists enabled instances that are not signed in, marked `signedOut` and not asked.
   */
  usage(scope: ProviderScope, options?: { includeSignedOut?: boolean }): Promise<ProviderUsage[]>
  /** The instances the usage page lists (enabled ones with a usage reader, signed in or not), without reading any. */
  usageSlots(scope: ProviderScope): Array<{ id: string; label: string; signedOut?: true; onRequestOnly?: true; kind?: string }>
  /** One listed instance's usage, as `usage` reads it; undefined for an instance the page does not list. */
  usageFor(scope: ProviderScope, instanceId: string): Promise<ProviderUsage | undefined>
  /** Uses one limit-reset credit of a listed, signed-in instance whose runtime has them. */
  useLimitReset(scope: ProviderScope, instanceId: string, creditId: string | undefined): Promise<UseLimitResetResponse>
  /** Saves or clears the management key of the proxy a listed instance's usage is read through (`DriverRuntime.usageProxyKey`). */
  setUsageProxyKey(scope: ProviderScope, instanceId: string, key: string): Promise<UsageProxyKeyResult>
  clearUsageProxyKey(scope: ProviderScope, instanceId: string): void
  add(input: AddInstanceInput): Promise<InstanceSnapshot>
  /** `add`, telling whether the entry existed already (a fixed-id entry is then returned unchanged). */
  addInstance(input: AddInstanceInput): Promise<{ snapshot: InstanceSnapshot; existed: boolean }>
  /** Saves the entry's secret (`DriverRuntime.setSecret`), then checks it again. The value is never logged or emitted. */
  setSecret(instanceId: string, value: string): Promise<InstanceSnapshot>
  /** Deletes any instance, built-in ones too; a vendor agent is not seeded again. */
  remove(instanceId: string): Promise<void>
  configure(instanceId: string, patch: InstanceConfigPatch): Promise<InstanceSnapshot>
  /** Turns the instance on or off on this computer. */
  setEnabled(instanceId: string, enabled: boolean): Promise<InstanceSnapshot>
  install(instanceId: string): Promise<ProviderOperationStarted>
  /**
   * Deletes the files Mousse downloaded for the instance. Other entries using them (in this or
   * another profile) block it with the list of who uses them, unless `force`.
   */
  removeInstall(instanceId: string, options: { force: boolean }): Promise<RemoveInstallResult>
  /**
   * Cancels a running install or update; false when it is not running. A sign-in is cancelled only from where it was
   * started (`options.remote`, as for `respondSignIn`).
   */
  cancelInstall(operationId: string, options?: { remote?: boolean }): Promise<boolean>
  /**
   * Updates the CLI; with `version`, rolls back to that earlier version instead (the snapshot's `rollback`): Mousse's
   * own install restores the files it kept; a copy the user installed runs its owner's command for that version and
   * succeeds only when the CLI then reads it.
   */
  update(instanceId: string, version?: string): Promise<ProviderOperationStarted>
  /**
   * `method` picks one of the driver's sign-in methods; absent = its default. `options.remote`: started from another of
   * the user's computers (`LoginSessionOptions.remote`), as the protocol handler reads it from the connection.
   */
  signIn(instanceId: string, method?: string, options?: { remote?: boolean }): Promise<ProviderOperationStarted>
  /**
   * False when the operation or prompt is no longer waiting, and when it was not started from where the answer comes:
   * a sign-in started from another computer (`options.remote`, read from the connection) takes answers only from such
   * a call, whose computer `OwnerRoutes` holds to the one that started it; one started here only from here.
   */
  respondSignIn(operationId: string, response: SignInResponse, options?: { remote?: boolean }): Promise<boolean>
  signOut(instanceId: string): Promise<InstanceSnapshot>
  /** Bypasses the probe cache. */
  recheck(instanceId: string): Promise<InstanceSnapshot>
  /**
   * The provider's own settings file (Claude Code's `settings.json` in the entry's account home), with
   * secret values masked; undefined for a provider whose file Mousse does not edit.
   */
  vendorSettings(instanceId: string): VendorSettingsView | undefined
  /**
   * Sets or removes one setting in that file, then checks every entry reading it again. An edit on a
   * file changed since `expectedRevision` is refused. Resolves with the masked view.
   */
  setVendorSetting(input: SetVendorSettingInput): Promise<VendorSettingsView>
  /** Codex: the model provider the entry runs on, or the one its config.toml offers; undefined for other agents. */
  modelRoute(instanceId: string): ModelRouteView | undefined
  /**
   * Agrees to the provider config.toml offers (its table and base URL, as the person saw them), or
   * `null` for ChatGPT again. Every process and token on the old route ends. Refused for an entry
   * Mousse manages, and when the file no longer offers what was agreed to.
   */
  setModelRoute(input: SetModelRouteInput): Promise<ModelRouteView>
  /** The settings file an entry added with `input` would read, before it is added (the Add dialog's setup choice). */
  addPreview(input: Pick<AddInstanceInput, 'driver' | 'config'>): AddPreview
  refreshModels(instanceId: string): Promise<InstanceSnapshot>
  /**
   * Refreshes the model list of every enabled instance (Settings → Providers → "Refresh models"),
   * at most two at a time. An instance that is not signed in or has a chat running is skipped; one
   * whose refresh fails is reported, never thrown. Results come in the order of the instances.
   */
  refreshAllModels(): Promise<ModelRefreshResult[]>
  setModelPrefs(instanceId: string, patch: ModelPrefsPatch): Promise<InstanceSnapshot>
  /**
   * Moves a model API entry to the agent that now serves it (`FOLDED_INTO_AGENT`): the old entry is
   * turned off (never deleted) and records `movedTo`, the defaults that named it are rewritten and
   * listed, and threads pinned to it continue on the agent with their history handed over.
   * `copyKey` saves the old entry's API key as the agent's own first (only when the user ticks it).
   */
  move(fromInstanceId: string, toInstanceId: string, options?: { copyKey?: boolean }): Promise<MoveResult>
  /** Snapshot changes (`snapshots$`) and operation progress; returns the unsubscribe. */
  subscribe(listener: (event: HarnessGatewayEvent) => void): () => void
}

export interface HarnessRegistry {
  /** Agents of the ACP registry that fit this computer, best match first. */
  search(query: string): Promise<RegistryAgentView[]>
  /** A registry agent's cached icon, read from disk only. */
  icon?(agentId: string): { iconDataUrl: string; iconMonochrome: boolean } | undefined
  /**
   * Fetches a registry agent's icon when the cached list names one never fetched for this version
   * of the agent; never downloads the list. True when one was stored.
   */
  cacheIcon?(agentId: string): Promise<boolean>
}

export type HarnessGatewayEvent =
  | { type: 'snapshots'; data: ProviderSnapshotsEvent }
  | { type: 'operation'; data: ProviderOperationEvent }

export interface HarnessCatalog {
  /** Models of an instance with prefs applied, in display order (hidden ones included and flagged). */
  models(instanceId: string, scope: ProviderScope): InstanceModel[]
  /** A custom model the user added to the instance and has not hidden; runtimes run it by this definition. */
  customModel(instanceId: string, modelId: string): CustomModel | undefined
  /**
   * Images in a Mousse tool's result reach the model a runtime with its own loop runs (the browser's
   * vision): a custom model's stated capability, the selected Pi model's image support, a driver's
   * `mcpImageResults`, or an ACP agent's `promptCapabilities.image`. Unknown is no.
   */
  toolImages(instanceId: string, modelId: string): boolean
  /**
   * Whether a model on `instanceId` accepts inline prompt images (optionally checked for one `mimeType`, e.g. GIF is
   * dropped on ACP/Antigravity transports). Unknown is no.
   */
  promptImages(instanceId: string, modelId: string, mimeType?: string): boolean
  /**
   * What Add provider offers (`providers.catalog.addOptions`): every driver's options, each with
   * the exact `instances.add` input and whether this profile has it already.
   */
  addOptions(): ProviderAddOption[]
}

/**
 * One turn. PR 1 drivers wrap today's adapters, so a turn carries the adapter turn contract with
 * the attempt's immutable binding; `HarnessEvent` streaming replaces the sink when drivers stop
 * wrapping adapters.
 */
export interface TurnSpec {
  binding: ExecutionBinding
  /**
   * The binding of the thread's previous run on the same instance. Its native session is resumed
   * only when that binding has the same home, account (generation and identity) and config
   * revision; otherwise the turn hands the history over instead.
   */
  previous?: ExecutionBinding
  input: TurnInput
  sink: TurnSink
  control: TurnControl
  /** The adapter host; the gateway adds the turn's `bridge` from `app`. */
  host: AdapterHost
  /** The turn's app-tool context, from which the gateway mints its `TurnBridge`. */
  app?: TurnAppContext
  /**
   * Instructions of the turn's own (an agent definition's system prompt): they replace the
   * runtime's default instructions or are appended to them. Not policy.
   */
  instructions?: { text: string; placement: 'replace' | 'append' }
  /** `ephemeral`: the turn runs in a session of its own that is not kept for the thread. Default `thread`. */
  session?: 'thread' | 'ephemeral'
  /**
   * The attempt's ordinal in its run (1 for the first; a retry, recovery or steer restart is later).
   * Absent: a first attempt. A later attempt of a run with a count limit and no count record in
   * this process fails closed.
   */
  attemptOrdinal?: number
  /**
   * Where the run's request and tool-call counts are kept, for a caller that shares one allowance
   * across runs (PR 6's activations). Default: the run's own counters, shared by its attempts. The
   * limits are always the binding's policy.
   */
  counters?: CounterScope
  /**
   * Where the run's token and USD spend is reserved and settled, for a caller that shares one
   * allowance across runs (PR 6). Default: the run's own ledger, shared by its attempts. The limits
   * are always the binding's policy.
   */
  spend?: SpendScope
}

/** What the `turn.start` executor knows of a turn's app tools, for its bridge (PR 2 §2). */
export interface TurnAppContext {
  /** The token of the turn's registered app-tool context (`AppToolTurns`). */
  turnToken: string
  /** The agent access level granted to the run (SPEC §15.1); absent is `lineage`. */
  accessLevel?: AgentAccessLevel
  /**
   * The thread's capability revision (`ToolRegistry.capabilityRevision`): when it differs from the last turn's, the
   * turn gets a new credential epoch, so the runtime takes the list the thread holds now.
   */
  capabilityRevision?: string
  /** The turn may attach the Mousse MCP server (a run engine run). */
  mcpEligible: boolean
  /**
   * App tools the turn cannot run without (an agent definition's granted ones): a turn whose Mousse
   * MCP bearer cannot be issued is refused before the runtime starts, never run without them.
   */
  requiredTools?: readonly string[]
  skillsSnapshot?: SkillsRegistrySnapshot
  /**
   * The session text and turn preamble, given whether the server and the MCP relay were attached; with `catalogue`
   * false, a catalogue turn's texts as they are with the catalogue off (`TurnBridge.catalogueOff`).
   */
  instructions(mcpAttached: boolean, relayAttached?: boolean, catalogue?: boolean): { sessionInstructions: string; turnPreamble: string }
  /**
   * The definition authority of the turn's registered app tools (`AppToolTurn.definition`): its one
   * source. The gateway hands the same object to the runtime (`AdapterHost.definition`), so Pi's
   * built-ins and the app and MCP tools are held to one authority.
   */
  definition?: DefinitionAuthority
  /**
   * A bot turn's authority (`AppToolTurn.bot`, PR 6 §4): its one source, handed to the runtime as
   * `AdapterHost.bot` so built-ins and app and MCP tools are held to one authority.
   */
  bot?: BotAuthority
  /**
   * The MCP relay for this turn: the catalogue revision (a soft reopen key for the runtime) and, per
   * runtime, whether the relay is on. Absent: no relay (a bot or definition turn, or no catalogue).
   */
  relay?: { revision: string; runtimes: Partial<Record<McpRelayRuntime, boolean>> }
  /** The thread's tool catalogue is on for the turn (`AppToolTurn.threadCatalogue`); the runtime's bridge carries it. */
  threadCatalogue?: true
}

export interface TurnHandle {
  readonly result: Promise<TurnResult>
  interrupt(): Promise<'interrupted' | 'not_active'>
  /** The provider session reference once known (`TurnSink.providerRef`). */
  providerRef(): ProviderRef | undefined
}

// -------------------------------------------------------------------------------------------------
// Implementation

/** Probes refresh at most this often, and only when a client asks (page open, recheck, turn). */
export const PROBE_TTL_MS = 10 * 60_000

/** The bot runner entry earlier builds of Bot Phase 1 added (`removeRetiredBotRunner`). */
const RETIRED_BOT_RUNNER = { id: 'claude:bots', name: 'Claude for bots' } as const
/** How long a probe waits for the login-shell PATH before searching the inherited PATH only. */
const SHELL_PATH_WAIT_MS = 3_000
/** A forced check on Windows reads the stored PATH again when the last reading is older than this. */
const SEARCH_PATH_REFRESH_MS = 30_000
/** How often the newest published versions are asked for; `LATEST_TTL_MS` limits real lookups. */
const LATEST_CHECK_INTERVAL_MS = 60 * 60_000
/** How often an owner's update looks again whether the chats it waits for have finished. */
const OWNER_UPDATE_WAIT_POLL_MS = 1_000

/** An executable's path as a key: Windows paths compare without case. */
function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path
}

/**
 * Where the newest version of an instance's CLI is read: for a driver published under several
 * names, the package or formula the copy came from (none when that is unknown); else Homebrew's
 * own tap for a copy Homebrew installed (the version `brew upgrade` reaches); else the driver's source.
 */
export function latestSourceFor(driver: Pick<HarnessDriver, 'latestVersion' | 'brewName' | 'packageOf'>, binary: InstanceBinary | undefined): LatestVersionSource | undefined {
  const brewSource = (name: string): LatestVersionSource => {
    const brew = binary?.path ? join(dirname(binary.path), 'brew') : undefined
    return { kind: 'brew', name, ...(brew && existsSync(brew) ? { brew } : {}) }
  }
  if (driver.packageOf && isPackageOwner(binary?.owner)) {
    if (!binary?.package) return undefined
    return binary.owner === 'brew' ? brewSource(binary.package) : { kind: 'npm', package: binary.package }
  }
  if (binary?.owner === 'brew' && driver.brewName) return brewSource(driver.brewName)
  return driver.latestVersion
}

/** Every enabled, signed-in instance's model list is refreshed this often (`startModelRefreshSchedule`). */
export const MODEL_REFRESH_INTERVAL_MS = 3 * 60 * 60_000
/** The first scheduled pass runs this long after start-up, once the app is up and quiet. */
export const MODEL_REFRESH_STARTUP_DELAY_MS = 2 * 60_000
/** Model refreshes running at once (Claude Code and Codex start a CLI each). */
const MODEL_REFRESH_CONCURRENCY = 2
/** Coalesce nearby desktop opens, including retries of an unsuccessful refresh. */
const DESKTOP_MODEL_REFRESH_INTERVAL_MS = 5 * 60_000
/** Test-only: replaces `MODEL_REFRESH_INTERVAL_MS`, in milliseconds. */
const MODEL_REFRESH_INTERVAL_ENV = 'MOUSSE_MODEL_REFRESH_INTERVAL_MS'
/** A one-shot request ends with `timeout` after this long without a provider event. */
export { ONE_SHOT_INACTIVITY_MS }
/** A usage read gives up after this long (the usage page shows the instance as unreadable). */
export const USAGE_READ_MS = 15_000
/** How long turn admission waits for the account check; past it the account counts as unknown. */
export const TURN_ACCOUNT_CHECK_MS = 10_000
/**
 * The longest a listing (`snapshots`, `llmProviders`) waits for first checks: past an ordinary
 * check's own deadlines (shell path, version, sign-in), and a bound for a forced one.
 */
export const FIRST_CHECK_WAIT_MS = 35_000

export interface HarnessGatewayOptions {
  /** Test seam only: what bot runtimes still lack (default `BOT_RUNTIME_GAPS`: bots are refused). */
  botRuntimeGaps?: readonly string[]
  profileHome: string
  installationHome: string
  instanceMap: ProviderInstanceService
  drivers: readonly HarnessDriver[]
  questions: UserQuestionService
  /** Model prefs persistence; in memory when absent. */
  prefs?: ModelPrefsStore
  /** Remembered model names; in memory when absent. */
  names?: ModelNamesStore
  /** The folder sign-in and model listing run in (the profile's repo root). */
  cwd?: () => string
  /** Display names of pi providers (`ProviderAuthService.getProviderDisplayName`). */
  piDisplayName?: (providerId: string) => string
  shellPath?: () => Promise<ShellPathResult>
  /**
   * Reads the PATH again for a forced check (Recheck, after an install, before an update), so a CLI
   * installed or moved since Mousse started is found without a restart. Default: on Windows, the PATH and
   * version-manager folders stored in the registry, when `shellPath` is the default; elsewhere none (the
   * login shell is read once).
   */
  recaptureShellPath?: () => Promise<ShellPathResult>
  /**
   * The desktop session's display variables as they are now (Linux, `graphicalSession.ts`), read before
   * each turn: the instance's environment takes them, so its agent and the tools it starts (a GUI MCP
   * server) reach the current desktop even when Mousse started before it or outlived a logout. Absent: none.
   */
  graphicalSession?: () => Promise<GraphicalSession | undefined>
  probeTimeouts?: Partial<typeof PROBE_TIMEOUTS>
  now?: () => number
  /** Newest published CLI versions; looked up in the npm registry at most daily by default. */
  latest?: LatestVersionCache
  /** Test seam: the turn-admission account check deadline (`TURN_ACCOUNT_CHECK_MS`). */
  accountCheckMs?: number
  /**
   * The profile's own default selections (Settings), rewritten when an entry moves; returns what
   * changed, for the Move dialog. Project defaults are the gateway's own.
   */
  defaults?: { rewrite(from: string, to: { instanceId: string; llmProvider: string; model(pick: ModelPick): ModelPick }): string[] }
  /**
   * Whether another profile of this device still has an unmoved entry `instanceId` (or cannot be
   * read), so a sign-in the profiles share is kept when this profile moves. Absent: none does.
   */
  otherProfilesUse?: (instanceId: string) => boolean
  /** Test seam: the agent a model API moves to (`FOLDED_INTO_AGENT`). */
  foldedInto?: (providerId: string | undefined) => HarnessDriverKind | undefined
  /** The ACP agent registry; without it the search finds nothing. */
  registry?: HarnessRegistry
}

interface InstanceRecord {
  instanceId: string
  entry: ProviderInstanceConfig
  driver: HarnessDriver
  config: InstanceConfig
  builtIn: boolean
  /** Driver, revision and home: a change builds a new runtime. */
  key: string
  env: InstanceEnv
  runtime: DriverRuntime
  /** Turns running on this runtime; a replaced runtime stops once they end. */
  active: number
  retired?: boolean
  /** The turns running or being admitted on this runtime, one per attempt, so a removal or disable can stop them. */
  turns: Map<string, TurnEntry>
  /** Set when the instance was removed or turned off on the device: no turn is admitted or dispatched until lifted. */
  stopped?: { reason: StopReason }
}

type StopReason = 'removed' | 'disabled'

interface VendorSettingsTarget {
  path: string
  shared: boolean
  file: DriverSettingsFile
}

/** One attempt on a runtime. */
interface TurnEntry {
  threadId: string
  /** The provider session, once the adapter published it. */
  ref?: ProviderRef
  /** Aborted (with the typed instance error) when the instance is removed or turned off. */
  cancel: AbortController
  /** Why this attempt was stopped, when it was. */
  stoppedFor?: StopReason
  /** The attempt's thread was told it was stopped. */
  noticed?: boolean
  /** The attempt ended with a complete result in spite of the stop: nothing is left to tell its thread. */
  completed?: boolean
  /** A native interrupt for the session already went out. */
  interrupted?: boolean
  /** Settles when the attempt's result has settled. */
  done: Promise<void>
  finish(): void
}

interface ProbeState {
  result?: ProbeResult
  lastGood?: ProbeResult
  checkedAtMs?: number
  probing?: Promise<void>
  refreshModelsAfterProbe?: boolean
  /** What this run's refreshes found; the age of a list kept on disk comes from the runtime (`modelsRefreshedAt`). */
  models?: { refreshedAt?: string; error?: string; live?: boolean }
  /** The account read running for a turn admission (resolves undefined = unknown). */
  accountCheck?: Promise<string | undefined>
  /** The signed-in account without its home (`accountFingerprint`), to tell two instances on one account. In memory only. */
  fingerprint?: string
  /** The last start-up check: what it found, for which executable and config revision. */
  handshake?: { runs: ProbeResult['runs']; fingerprint?: BinaryFingerprint; revision: number }
  /**
   * The one retry of a first check that timed out has started (`awaitFirstChecks`): after it, a
   * timed-out instance is checked again only when its result is due, like any other.
   */
  firstRetried?: boolean
}

/** A removed instance's state directory, deleted once nothing uses it any more. */
interface Removal {
  dir: string
  /** Checks of the instance still running when it was removed. */
  pending: number
}

interface Operation {
  started: ProviderOperationStarted
  session?: LoginSession
  /** The prompt or choice the sign-in waits on. */
  prompt?: { promptId: string; kind: 'prompt' | 'select' }
  /**
   * The pasted-code fallback the sign-in waits on alongside (a redirect URL or code). It may be
   * answered from its own prompt or from any browser-link prompt of the operation, which is where
   * the page offers "paste the redirect URL", whichever came first.
   */
  manualCode?: string
  urlPrompts: string[]
  /** The browser link the sign-in showed last; a paste field that follows it is shown with it. */
  lastUrl?: Extract<SignInPrompt, { type: 'auth_url' }>
  prompts: number
  progress?: InstallProgress
  /**
   * An owner's update: the executable it replaces (`pathKey`), and the operation of every
   * entry that asked for it. The first one runs the command; the others follow it to its end.
   */
  shared?: { executable: string; members: Operation[] }
  cancel(): boolean
}

/** A bot turn's relay revision: the names of the MCP tools it was offered, so a changed set opens a new listing. */
function botRelayRevision(bot: BotAuthority): string {
  return createHash('sha256').update(JSON.stringify((bot.mcpTools ?? []).map((tool) => tool.name).sort())).digest('hex').slice(0, 12)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Deletes a removed instance's state directory except its private home: sign-in files are never
 * deleted by Mousse, only by signing out. Only a home that is missing or listed as empty goes with
 * the rest; a home that cannot be inspected is kept like any other (fail closed). Throws the first
 * failure after trying every other entry, so the caller reports what was left behind.
 */
function removeStateDir(dir: string): void {
  const home = join(dir, 'home')
  let keepHome = false
  let failure: unknown
  try {
    keepHome = readdirSync(home).length > 0
  } catch (error) {
    // Only "no such directory" proves there is no home; any other error leaves the home alone.
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
      keepHome = true
      failure = error
    }
  }
  if (!keepHome) {
    rmSync(dir, { recursive: true, force: true })
    return
  }
  for (const name of readdirSync(dir)) {
    if (name === 'home') continue
    try {
      rmSync(join(dir, name), { recursive: true, force: true })
    } catch (error) {
      failure ??= error
    }
  }
  if (failure) throw failure
}

function harnessFail(code: HarnessErrorCode, message: string, instanceId?: string): never {
  throw harnessAppError({ code, message, ...(instanceId ? { instanceId } : {}) })
}

/** The Move prompt of an instance a Mousse update retired, while it has not moved. */
function retiredPrompt(driver: HarnessDriver, instanceId: string, config: InstanceConfig): RetiredPrompt | undefined {
  return config.movedTo ? undefined : driver.retired?.(instanceId)
}

/** The refusal of a turn on a retired entry: where to go, for callers with no Move button. */
function retiredError(name: string, prompt: RetiredPrompt, instanceId: string) {
  return harnessAppError({
    code: 'provider_retired',
    message: `${name} was retired by a Mousse update. Move it to ${prompt.target} in Settings → Providers to keep chatting. Your chats stay.`,
    instanceId
  })
}

/** The provider-instance error codes the run engine reports, as harness codes for `resolve()`. */
function asHarnessError(error: unknown, instanceId: string): unknown {
  const code = (error as { code?: unknown } | undefined)?.code
  if (code === PROVIDER_INSTANCE_ERROR_CODES.unknown) return harnessAppError({ code: 'instance_unknown', message: errorText(error), instanceId })
  if (code === PROVIDER_INSTANCE_ERROR_CODES.disabled) return harnessAppError({ code: 'instance_disabled', message: errorText(error), instanceId })
  return error
}

/** In-memory prefs (tests, single-process tools). */
function memoryPrefs(): ModelPrefsStore {
  let value: Record<string, ModelPrefs> = {}
  return { read: () => value, write: (next) => { value = next } }
}

function memoryNames(): ModelNamesStore {
  let value: Record<string, Record<string, string>> = {}
  return { read: () => value, write: (next) => { value = next } }
}

export class Harness implements HarnessGateway {
  readonly instances: HarnessInstances
  readonly catalog: HarnessCatalog
  readonly registry: HarnessRegistry
  readonly instanceMap: ProviderInstanceService
  private readonly drivers = new Map<HarnessDriverKind, HarnessDriver>()
  private readonly records = new Map<string, InstanceRecord>()
  /** Registry agents whose icon is being fetched for a snapshot. */
  private readonly iconRequests = new Set<string>()
  private liveHost: LiveProcessHost | null = null
  private mcp: McpAttachmentProvider | null = null
  private readonly retired = new Set<InstanceRecord>()
  private readonly runtimeStops = new Map<InstanceRecord, { promise: Promise<void>; failed?: true }>()
  private shutdown?: Promise<void>
  /**
   * The stops of a removal or disable still running, per instance (each settles, never rejects). They
   * belong to the instance, not to a runtime, so a reconfiguration or a runtime that finished its
   * turns cannot drop them: a turn admitted later waits for every one.
   */
  private readonly stopBarriers = new Map<string, Set<Promise<void>>>()
  private readonly removals = new Map<string, Removal>()
  /**
   * The key deletion of a removal still running, per instance (settles, never rejects). An add of
   * the same id, and the old methods that save a key for it, wait for it: a key saved for the
   * entry added back is never deleted by the removal before it.
   */
  private readonly removing = new Map<string, Promise<void>>()
  /** The account reading `bind` took, for the `startTurn` of that binding (once). */
  private readonly boundAccounts = new WeakMap<ExecutionBinding, { accountId?: string }>()
  private readonly probes = new Map<string, ProbeState>()
  /** Entries being moved now (`move`): one move at a time per entry. */
  private readonly moving = new Set<string>()
  /** Sign-outs started per instance (`signOut`), so a move that copies a key never undoes one. */
  private readonly signOutsStarted = new Map<string, number>()
  private readonly facts: RuntimeFactsStore
  /** Executable stats taken when no probe recorded one, reused for the probe TTL. */
  private readonly stats = new Map<string, { fingerprint?: BinaryFingerprint; atMs: number }>()
  /** Threads already told that an instance approves tools itself (`thread|instance`). */
  private readonly toolNotices = new Set<string>()
  /** Each run's own request and tool-call counts (`budgets: 'hard'`), shared by its attempts. */
  private readonly runCounters = new RunCounterBook()
  /** Fitted copies of attached images shared across retries, steers and one-shots. */
  private readonly imageDeliveryCache = new ImageDeliveryCache()
  /** Bindings made for a selection that named a moved entry: their thread is told once. */
  private readonly boundMoves = new WeakMap<ExecutionBinding, { from: string; model?: { from: string; to: string } }>()
  private readonly operations = new Map<string, Operation>()
  /** The executables an owner's update is replacing now (`pathKey`). */
  private readonly replacing = new Set<string>()
  /** What this start's reconcile found about a vendor file an older Mousse changed, per instance. */
  private readonly settingsNotices = new Map<string, NonNullable<InstanceSnapshot['settingsNotice']>>()
  private readonly listeners = new Set<(event: HarnessGatewayEvent) => void>()
  private readonly scopes: HarnessScopeStore
  private readonly counters: InstanceCounterStore
  private readonly latest: LatestVersionCache
  /** The last version of each executable a turn finished on, for "Go back to" (`rollbackFor`). */
  private readonly worked: WorkedVersions
  private readonly prefs: ModelPrefsService
  private readonly names: ModelNamesService
  private searchPath: string[] = []
  private readonly shellPath: Promise<void>
  /** When `searchPath` was last read (`now()`), and a reading underway (`refreshSearchPath`). */
  private searchPathAt = -Infinity
  private searchPathReading?: Promise<void>
  private stopped = false
  /**
   * Model refreshes queued or running, one per instance: a second ask for the same instance (the
   * schedule, a probe that saw a new program, a click) joins it instead of starting another.
   */
  private readonly modelRefreshes = new Map<string, Promise<void>>()
  private lastDesktopModelRefresh = -Infinity
  private modelSlots = 0
  private readonly modelWaiting: Array<() => void> = []
  private modelSchedule?: { interval: ReturnType<typeof setInterval>; startup: ReturnType<typeof setTimeout>; latest: ReturnType<typeof setInterval>; intervalMs: number }

  constructor(private readonly options: HarnessGatewayOptions) {
    this.instanceMap = options.instanceMap
    for (const driver of options.drivers) {
      if (this.drivers.has(driver.kind)) throw new Error(`A driver for ${driver.kind} is already registered.`)
      // Add provider's options are added under fixed ids; a driver without them could not say which.
      if (driver.addOptions && !driver.instanceIdFor) throw new Error(`The ${driver.kind} driver offers Add options but no fixed instance ids (instanceIdFor).`)
      this.drivers.set(driver.kind, driver)
    }
    this.upgradeDrivers()
    this.scopes = new HarnessScopeStore(options.profileHome)
    this.counters = new InstanceCounterStore(options.profileHome)
    this.facts = new RuntimeFactsStore(options.profileHome)
    this.latest = options.latest ?? new LatestVersionCache(options.profileHome, options.now ? { now: options.now } : {})
    this.worked = new WorkedVersions(options.profileHome)
    this.prefs = new ModelPrefsService(options.prefs ?? memoryPrefs())
    this.names = new ModelNamesService(options.names ?? memoryNames())
    // Captured once at boot; probes that ran before it arrived and found nothing run again.
    this.shellPath = (options.shellPath ?? sharedShellPath)()
      .then((result) => this.useShellPath(result))
      .catch(() => {})
    this.instances = {
      snapshots: (scope) => this.snapshots(scope),
      refreshStaleModelsOnDesktopOpen: () => this.refreshStaleModelsOnDesktopOpen(),
      usage: (scope, options) => this.usage(scope, options),
      usageSlots: (scope) => this.usageIds(scope, true).map(({ instanceId, signedOut }) => {
        const record = this.record(instanceId, { allowDisabled: true })
        // The provider's kind as its picker entry names it, locked entries included (`usage.limits` keys accounts by it).
        const kind = record.runtime.llmProvider?.()?.id
        return { id: instanceId, label: this.displayName(record), ...(signedOut ? { signedOut: true as const } : {}), ...(record.runtime.usageOnRequest ? { onRequestOnly: true as const } : {}), ...(kind ? { kind } : {}) }
      }),
      useLimitReset: async (scope, instanceId, creditId) => {
        const listed = this.usageIds(scope, false).find((entry) => entry.instanceId === instanceId)
        const record = listed && this.recordOrUndefined(instanceId)
        if (!record?.runtime.useLimitReset) throw new Error('This provider has no limit resets to use.')
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), USAGE_READ_MS * 2)
        try {
          return await record.runtime.useLimitReset(creditId, controller.signal)
        } finally {
          clearTimeout(timer)
        }
      },
      setUsageProxyKey: async (scope, instanceId, key) => {
        const listed = this.usageIds(scope, true).some((entry) => entry.instanceId === instanceId)
        const proxyKey = listed ? this.recordOrUndefined(instanceId)?.runtime.usageProxyKey : undefined
        if (!proxyKey) return { ok: false, reason: 'no_proxy' }
        return proxyKey.set(key, AbortSignal.timeout(USAGE_READ_MS))
      },
      clearUsageProxyKey: (scope, instanceId) => {
        if (this.usageIds(scope, true).some((entry) => entry.instanceId === instanceId)) this.recordOrUndefined(instanceId)?.runtime.usageProxyKey?.clear()
      },
      usageFor: async (scope, instanceId) => {
        const listed = this.usageIds(scope, true).find((entry) => entry.instanceId === instanceId)
        return listed ? this.readUsage(listed.instanceId, listed.signedOut) : undefined
      },
      add: async (input) => (await this.add(input)).snapshot,
      addInstance: (input) => this.add(input),
      setSecret: (instanceId, value) => this.setSecret(instanceId, value),
      remove: (instanceId) => this.remove(instanceId),
      configure: (instanceId, patch) => this.configure(instanceId, patch),
      setEnabled: (instanceId, enabled) => this.setEnabled(instanceId, enabled),
      install: (instanceId) => this.install(instanceId, 'install'),
      removeInstall: (instanceId, options) => this.removeInstall(instanceId, options),
      cancelInstall: async (operationId, options) => {
        const operation = this.operations.get(operationId)
        if (!operation || !this.answersFrom(operation, options)) return false
        return operation.cancel()
      },
      update: (instanceId, version) => (version === undefined ? this.update(instanceId) : this.rollback(instanceId, version)),
      signIn: (instanceId, method, options) => this.signIn(instanceId, method, options),
      respondSignIn: async (operationId, response, options) => this.respondSignIn(operationId, response, options),
      signOut: (instanceId) => this.signOut(instanceId),
      recheck: async (instanceId) => {
        this.refreshLatest([instanceId])
        await this.probe(instanceId, true, { handshake: true })
        return this.snapshot(instanceId, { kind: 'device' })
      },
      vendorSettings: (instanceId) => {
        const target = this.vendorSettingsTarget(this.record(instanceId, { allowDisabled: true }))
        return target ? this.readVendorSettings(target) : undefined
      },
      setVendorSetting: (input) => this.setVendorSetting(input),
      modelRoute: (instanceId) => this.record(instanceId, { allowDisabled: true }).runtime.modelRoute?.(),
      setModelRoute: (input) => this.setModelRoute(input),
      addPreview: (input) => this.addPreview(input),
      refreshModels: (instanceId) => this.refreshModels(instanceId),
      refreshAllModels: () => this.refreshAllModels(),
      move: (fromInstanceId, toInstanceId, options) => this.move(fromInstanceId, toInstanceId, options),
      setModelPrefs: async (instanceId, patch) => {
        const record = this.record(instanceId, { allowDisabled: true })
        // A runtime that cannot run a model by id does not offer adding one.
        if (patch.custom?.length && !record.driver.customModels)
          harnessFail('unsupported', `${record.driver.label} runs only the models it lists; custom models cannot be added.`, instanceId)
        // A retired entry takes no new custom model (the ones it has stay stored).
        const retired = retiredPrompt(record.driver, instanceId, record.config)
        const stored = new Set(this.prefs.get(instanceId).custom.map((model) => model.id))
        if (retired && patch.custom?.some((model) => !stored.has(model.id))) throw retiredError(this.displayName(record), retired, instanceId)
        this.prefs.set(instanceId, patch)
        this.changed(instanceId)
        return this.snapshot(instanceId, { kind: 'device' })
      },
      subscribe: (listener) => {
        this.listeners.add(listener)
        return () => this.listeners.delete(listener)
      }
    }
    this.registry = { search: (query) => options.registry?.search(query) ?? Promise.resolve([]) }
    this.catalog = {
      models: (instanceId) => {
        const record = this.record(instanceId, { allowDisabled: true })
        // A retired or replaced entry offers no model to choose, custom ones included (its prefs are kept).
        return retiredPrompt(record.driver, instanceId, record.config) || record.driver.replacedBy ? [] : modelsWithPrefs(record.runtime.models(), this.prefs.get(instanceId))
      },
      customModel: (instanceId, modelId) => {
        const prefs = this.prefs.get(instanceId)
        return hidesModel(prefs, modelId) ? undefined : prefs.custom.find((model) => model.id === modelId)
      },
      toolImages: (instanceId, modelId) => {
        const record = this.recordOrUndefined(instanceId)
        if (!record) return false
        const baseId = parseThinkingSuffixFromModelId(modelId).baseId
        const custom = this.prefs.get(instanceId).custom.find((model) => model.id === modelId || model.id === baseId)
        if (custom) return custom.capabilities.images
        if (record.driver.kind === 'pi') return findListedModel(record.runtime.models(), modelId)?.images === true
        if (record.driver.mcpImageResults === true) return true
        const prompt = this.currentFacts(instanceId)?.agentCapabilities?.promptCapabilities
        return typeof prompt === 'object' && prompt !== null && (prompt as { image?: unknown }).image === true
      },
      promptImages: (instanceId, modelId, mimeType) => this.supportsPromptImages(instanceId, modelId, mimeType),
      addOptions: () => this.addOptions()
    }
    // Before the first probe: launch settings and sign-outs an older Mousse left in vendor files.
    this.reconcileVendorMirrors()
  }

  // -- Resolution -------------------------------------------------------------------------------

  resolve(selection: ProviderSelection, scope: ProviderScope, purpose: ResolvePurpose): ResolvedSelection {
    let resolved: ResolvedTurnSelection
    try {
      resolved = this.resolveStored({ instanceId: selection.instanceId, llmProvider: '', model: selection.model, ...(selection.effort ? { effort: selection.effort } : {}) }, { purpose, scope })
    } catch (error) {
      throw asHarnessError(error, selection.instanceId)
    }
    return { selection: { ...selection, instanceId: resolved.instanceId }, driver: resolved.driver, caps: resolved.caps }
  }

  resolveStored(stored: Pick<ModelOverride, 'instanceId' | 'llmProvider' | 'model' | 'effort'>, options: ResolveStoredOptions): ResolvedTurnSelection {
    // A selection stored before #490 carries its reasoning level in the model.
    const selection = upgradeSelection(stored)
    const blank = !selection.instanceId?.trim() && !selection.llmProvider?.trim()
    if (blank || onRetiredBareRoute(selection.instanceId)) harnessFail('no_model_selected', 'No model is selected. Choose a model.', '')
    const named = this.instanceMap.instanceIdOf(selection)
    const target = this.movedTarget(named)
    // A retired entry is refused for every purpose, before it reads as turned off: turning it on
    // would not help. Reading or stopping work (`allowDisabled`) is not refused.
    if (!options.allowDisabled) {
      this.refuseRetiredId(target ?? named)
      this.refuseReplacedId(target ?? named)
    }
    const resolved = this.instanceMap.resolve(target ?? named, { allowDisabled: options.allowDisabled })
    const driver = this.drivers.get(resolved.entry.driver)
    if (!driver) fail('bad_request', `No provider adapter for driver ${resolved.entry.driver} (instance ${resolved.instanceId}).`)
    const config = driver.decodeConfig(resolved.entry.config, resolved.instanceId)
    const version = this.probes.get(resolved.instanceId)?.lastGood?.binary?.version
    // Chat titles are a single request: a driver with no route for one runs turns only. Whether this model may run one
    // now is admission's to say (`oneShot`).
    if (options.purpose === 'title' && !driver.oneShotRoute)
      harnessFail('unsupported', `${driver.label} cannot name chats. Choose another model for chat titles, or Automatic.`, resolved.instanceId)
    if (!options.allowDisabled) {
      if (selection.model && hidesModel(this.prefs.get(resolved.instanceId), selection.model))
        harnessFail('model_hidden', `${this.modelName(resolved.instanceId, selection.model)} is hidden. Show it in Settings → Providers or choose another model.`, resolved.instanceId)
    }
    const caps = driver.caps(config, version, this.currentFacts(resolved.instanceId), resolved.instanceId)
    // An instance that approves tools itself runs only turns a person drives; reading or stopping
    // work already running (`allowDisabled`) is never refused. A single request runs no tools: its route's facts and
    // label say what it holds (`oneShot/admission.ts`), not the entry's turns.
    if (!options.allowDisabled && options.purpose !== 'title' && !purposeAllowed(caps, options.purpose))
      throw harnessAppError({
        code: 'policy_unenforceable',
        message: `${driver.toolControlReason?.(config, version, resolved.instanceId) ?? `${this.labelOf(resolved.instanceId, driver)} approves tools itself.`} It runs only chats you drive. Choose another provider for this.`,
        missing: ['toolControl'],
        instanceId: resolved.instanceId
      })
    const { model, effort } = target ? this.movedModel(target, selection.model, selection.effort) : selection
    return {
      instanceId: resolved.instanceId,
      llmProvider: resolved.llmProvider,
      driver: driver.kind,
      model,
      ...(effort ? { effort } : {}),
      name: this.modelName(resolved.instanceId, model),
      caps,
      ...(driver.compactsNearWindow ? { compactsNearWindow: true as const } : {}),
      ...(target ? { movedFrom: named } : {}),
      ...(target && model !== selection.model ? { movedFromModel: selection.model } : {})
    }
  }

  /**
   * The agent's model for a model of an entry that moved to it: the same id when the agent has it
   * (its listing or a custom model of the user's), else the agent's own name for it
   * (`DriverRuntime.movedModel`, a family alias), else the agent's default (its first model). A
   * reasoning effort stays when the model it lands on takes it. The move lists every default whose
   * model changed, and a moved thread is told once.
   */
  private movedModel(instanceId: string, model: string, effort: string | undefined): { model: string; effort?: string } {
    const same = { model, ...(effort ? { effort } : {}) }
    const runtime = this.recordOrUndefined(instanceId)?.runtime
    if (!runtime) return same
    const available = this.catalog.models(instanceId, { kind: 'device' })
    if (!available.length) return same
    const find = (id: string | undefined) => (id ? available.find((entry) => entry.id === id) : undefined)
    const landed = find(model) ?? find(runtime.movedModel?.(model)) ?? available.find((entry) => !entry.hidden) ?? available[0]!
    if (landed.id === model) return same
    return { model: landed.id, ...(effort && landed.capabilities.efforts.includes(effort) ? { effort } : {}) }
  }

  /** The entry an instance moved to (one hop), when that entry still exists. */
  private movedTarget(instanceId: string): string | undefined {
    const entries = this.instanceMap.list()
    const movedTo = entries[instanceId]?.config?.movedTo
    return typeof movedTo === 'string' && movedTo !== instanceId && Object.prototype.hasOwnProperty.call(entries, movedTo) ? movedTo : undefined
  }

  /** The instance's name for messages, without building its runtime when it is not built yet. */
  private labelOf(instanceId: string, driver: HarnessDriver): string {
    const record = this.records.get(instanceId)
    return record ? this.displayName(record) : driver.label
  }

  /**
   * The instance's runtime facts while they still apply: recorded at its current config revision
   * and account generation, for the executable that is there now. Facts for another executable (a
   * self-update in place) are dropped, caps fall back to the driver's static preset, and a
   * start-up check is queued to record fresh ones. Bindings keep the caps they were made with.
   */
  private currentFacts(instanceId: string): RuntimeFacts | undefined {
    const facts = this.facts.get(instanceId)
    if (!facts) return undefined
    const counters = this.counters.get(instanceId)
    if (facts.configRevision !== counters.configRevision || facts.accountGeneration !== counters.accountGeneration) {
      this.facts.drop(instanceId)
      return undefined
    }
    const current = this.binaryFingerprint(instanceId, facts.binary.path)
    if (!sameBinary(current, facts.binary)) {
      this.facts.drop(instanceId)
      if (!this.stopped) queueMicrotask(() => void this.probe(instanceId, true, { handshake: true }))
      return undefined
    }
    return facts
  }

  /**
   * The executable's fingerprint: the last probe's, else a stat of `path` reused for the probe TTL
   * (never a stat on every resolve).
   */
  private binaryFingerprint(instanceId: string, path?: string): BinaryFingerprint | undefined {
    const probed = this.probes.get(instanceId)?.lastGood?.fingerprint
    if (probed) return probed
    if (!path) return undefined
    const cached = this.stats.get(path)
    if (cached && this.now() - cached.atMs < PROBE_TTL_MS) return cached.fingerprint
    const fingerprint = fingerprintOf(path)
    this.stats.set(path, { ...(fingerprint ? { fingerprint } : {}), atMs: this.now() })
    return fingerprint
  }

  /** Stores what the runtime reported about itself for the instance's current revision and account. */
  private captureFacts(record: InstanceRecord): void {
    let report
    try {
      report = record.runtime.runtimeFacts?.()
    } catch (error) {
      console.warn('[harness] could not read runtime facts', { instanceId: record.instanceId, error: errorText(error) })
      return
    }
    if (!report) return
    // Facts about another executable than the one there now (a report left from before an update,
    // or a start-up check that failed) are never stored: storing them would drop them again at the
    // next read and queue another check, without end.
    const current = this.probes.get(record.instanceId)?.lastGood?.fingerprint ?? fingerprintOf(report.binary.path)
    if (!sameBinary(current, report.binary)) return
    const counters = this.counters.get(record.instanceId)
    const facts: RuntimeFacts = { ...report, instanceId: record.instanceId, configRevision: counters.configRevision, accountGeneration: counters.accountGeneration }
    this.stats.delete(facts.binary.path)
    if (this.facts.set(record.instanceId, facts) && !this.stopped) this.changed(record.instanceId)
  }

  check(resolved: ResolvedTurnSelection, policy: RunPolicy): Enforceability {
    const record = this.recordOrUndefined(resolved.instanceId)
    const caps = record ? this.recordCaps(record) : resolved.caps
    const spendModel = hasSpendLimit(policy) ? record?.runtime.spendModel?.(agentModelId(resolved.model, resolved.effort)) : undefined
    const verdict = checkPolicy(caps, policy, resolved.instanceId, spendModel, record ? this.policyOptions(record) : undefined)
    // An agent definition names the provider that cannot hold it, for the editor and the run's error.
    if (!verdict.ok && verdict.error.missing?.includes('toolControl') && (policy.origin === 'definition' || policy.origin === 'workflow')) {
      const name = record ? this.displayName(record) : resolved.instanceId
      return { ok: false, error: { ...verdict.error, message: `${name} can't enforce this agent's workspace and tool limits yet, so it can't run agent definitions. ${verdict.error.message}` } }
    }
    return verdict
  }

  async bind(resolved: ResolvedTurnSelection, input: BindInput): Promise<ExecutionBinding> {
    // A selection resolved before its entry was removed binds nothing (a removed entry is unknown).
    if (this.instanceMap.isRemoved(resolved.instanceId))
      harnessFail('instance_unknown', `Provider instance "${resolved.instanceId}" was removed. Add it again in Settings → Providers, or choose another model.`, resolved.instanceId)
    const record = this.recordOrUndefined(resolved.instanceId)
    // Nothing is admitted on an instance signed out in Mousse or on a version with a known problem:
    // no account check, no runtime start.
    if (record) this.admissionGate(record)
    const accountId = record ? await this.currentAccount(record) : undefined
    const counters = this.counters.get(resolved.instanceId)
    // The attempt runs on the caps of this moment, whatever the runtime reports meanwhile.
    const caps = record ? this.recordCaps(record) : resolved.caps
    const requested = normalizePermissionMode(input.permissionMode)
    const { effective, supported } = this.resolvePermissionMode(record, caps, requested, input.cwd ?? undefined)
    if (effective.refused) throw harnessAppError(permissionModeRefusal(effective.reason, supported, resolved.instanceId))
    const binary = record ? this.probes.get(record.instanceId)?.lastGood?.fingerprint : undefined
    // The model is fixed here: a runtime that resolves `default` itself runs the bound model on
    // dispatch, retry and recovery, whatever its listing says by then.
    let model = resolved.model
    if (record?.runtime.concreteModel) {
      const concrete = record.runtime.concreteModel(model)
      if (!concrete) harnessFail('model_unavailable', `${this.displayName(record)} has no models listed. Refresh models, then try again.`, record.instanceId)
      model = concrete
    }
    const policy = freezePolicy({
      ...input.policy,
      // A caller's own approvals policy (a definition's, a bot's) wins; otherwise Full access is the
      // agent approving its own tools and every other mode asks.
      approvals: input.policy?.approvals ?? input.approvals ?? (effective.mode === 'full' ? 'grants' : 'ask'),
      permissionMode: effective.mode,
      ...(effective.mode !== requested ? { requestedPermissionMode: requested } : {}),
      origin: input.origin ?? 'interactive'
    })
    const binding: ExecutionBinding = {
      instanceId: resolved.instanceId,
      driver: resolved.driver,
      accountGeneration: counters.accountGeneration,
      homeId: record?.env.homeId ?? DEFAULT_HOME_ID,
      configRevision: counters.configRevision,
      ...(accountId ? { accountId } : {}),
      model,
      ...((input.effort ?? resolved.effort) ? { effort: input.effort ?? resolved.effort } : {}),
      policy,
      ...(input.policy ? { policyDigest: policyDigest(policy) } : {}),
      caps: { ...caps },
      factsRevision: record ? this.facts.revision(record.instanceId) : 0,
      ...(binary ? { binary: { ...binary } } : {})
    }
    this.boundAccounts.set(binding, accountId ? { accountId } : {})
    if (resolved.movedFrom)
      this.boundMoves.set(binding, { from: resolved.movedFrom, ...(resolved.movedFromModel ? { model: { from: resolved.movedFromModel, to: resolved.model } } : {}) })
    return binding
  }

  nativeToolNames(instanceId: string, tools: readonly NeutralTool[]): { ok: true; names: string[] } | { ok: false; error: HarnessError & { code: 'policy_unenforceable' } } {
    const record = this.record(instanceId)
    const driver = record.driver
    const mapped = mapNeutralTools(driver.nativeToolNames ? (neutral) => driver.nativeToolNames!(neutral, record.config) : undefined, tools)
    if (mapped.ok) return mapped
    const reason = `${this.displayName(record)} has no tool for ${mapped.unmapped.join(', ')}.`
    return { ok: false, error: { code: 'policy_unenforceable', message: `This provider cannot enforce the requested restrictions (toolControl). ${reason}`, missing: ['toolControl'], reason, instanceId } }
  }

  botWithheldTools(instanceId: string): readonly NeutralTool[] {
    const record = this.recordOrUndefined(instanceId)
    if (!record?.driver.botWithheldTools) return []
    return record.driver.botWithheldTools(record.config, this.probes.get(record.instanceId)?.lastGood?.binary?.version, record.instanceId)
  }

  botSandbox(instanceId: string): BotSandboxSupport | undefined {
    const record = this.recordOrUndefined(instanceId)
    if (!record?.driver.botSandbox) return undefined
    try {
      return record.driver.botSandbox(record.config, record.env, record.instanceId)
    } catch (error) {
      console.warn("[harness] could not read how the instance sandboxes a bot's commands", { instanceId, error: errorText(error) })
      return undefined
    }
  }

  async refreshPolicyFacts(instanceId: string): Promise<void> {
    const record = this.recordOrUndefined(instanceId)
    if (!record?.driver.readPolicyFacts) return
    try {
      await record.driver.readPolicyFacts(record.config, record.instanceId)
    } catch (error) {
      console.warn('[harness] could not read the instance\'s policy facts', { instanceId, error: errorText(error) })
    }
  }

  checkPolicy(instanceId: string, policy: RunPolicy, model?: string): Enforceability {
    let record: InstanceRecord
    try {
      record = this.record(instanceId)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, error: { code: 'policy_unenforceable', message, missing: ['toolControl'], reason: message, instanceId } }
    }
    const spendModel = model && hasSpendLimit(policy) ? record.runtime.spendModel?.(model) : undefined
    return checkPolicy(this.recordCaps(record), policy, instanceId, spendModel, this.policyOptions(record))
  }

  canHoldBot(instanceId: string, policy: RunPolicy, model?: string): Enforceability {
    const refuse = (reason: string): Enforceability => ({ ok: false, error: { code: 'policy_unenforceable', message: `This provider cannot enforce the requested restrictions (toolControl). ${reason}`, missing: ['toolControl'], reason, instanceId } })
    if (policy.authority?.kind !== 'bot') return refuse('This is not a bot policy.')
    let record: InstanceRecord
    try {
      record = this.record(instanceId)
    } catch (error) {
      return refuse(error instanceof Error ? error.message : String(error))
    }
    if (!this.policyOptions(record).hostApprovals) return refuse(`${this.displayName(record)} cannot hold a bot to its permissions.`)
    return this.checkPolicy(instanceId, policy, model)
  }

  async removeRetiredBotRunner(): Promise<boolean> {
    const entry = this.instanceMap.list()[RETIRED_BOT_RUNNER.id]
    const config = entry?.config as Record<string, unknown> | undefined
    if (!entry || entry.driver !== 'claude' || config?.profile !== 'locked' || config.displayName !== RETIRED_BOT_RUNNER.name) return false
    await this.remove(RETIRED_BOT_RUNNER.id)
    return true
  }

  private policyOptions(record: InstanceRecord): CheckPolicyOptions {
    return {
      hostApprovals: (record.runtime.botAuthority?.() ?? record.driver.botAuthority?.(record.config, record.instanceId)) === true,
      botApprovals: record.driver.botApprovals?.(record.config) === true,
      ...(this.options.botRuntimeGaps ? { botRuntimeGaps: this.options.botRuntimeGaps } : {})
    }
  }

  selectionOf(binding: ExecutionBinding): Pick<ModelOverride, 'instanceId' | 'llmProvider' | 'model' | 'effort'> {
    const entry = this.instanceMap.list()[binding.instanceId]
    // A binding recorded before #490 carries its reasoning level in the model.
    const { model, effort } = upgradeSelection({ model: binding.model, ...(binding.effort ? { effort: binding.effort } : {}) })
    return { instanceId: binding.instanceId, llmProvider: (entry && legacyProviderForInstance(binding.instanceId, entry)) || '', model, ...(effort ? { effort } : {}) }
  }

  /**
   * The instance's signed-in account right now, as `accountIdentity` hashes it; undefined when it
   * cannot be established in time. Every call reads it again, except that callers arriving while a
   * read runs share that read. Runtimes with native sessions or an identity of their own are
   * checked: the account decides whether a session may be resumed (Codex and Antigravity fence
   * through `auth({ force: true })`, others through `identity`).
   */
  private currentAccount(record: InstanceRecord): Promise<string | undefined> {
    if (!record.runtime.forgetConversation && !record.runtime.identity) return Promise.resolve(undefined)
    const state = this.probeState(record.instanceId)
    if (state.accountCheck) return state.accountCheck
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        controller.abort()
        resolve(undefined)
      }, this.options.accountCheckMs ?? TURN_ACCOUNT_CHECK_MS)
      timer.unref?.()
    })
    const runtime = record.runtime
    const check = runtime.identity
      ? runtime.identity(controller.signal).then((subject) => this.noteSubject(record, subject))
      : runtime.auth({ force: true, signal: controller.signal }).then((reading) => this.noteAuth(record, reading))
    const checking = Promise.race([check, deadline])
      .catch((error) => {
        console.warn('[harness] account check failed', { instanceId: record.instanceId, error: errorText(error) })
        return undefined
      })
      .then((accountId) => {
        clearTimeout(timer)
        if (state.accountCheck === checking) state.accountCheck = undefined
        return accountId
      })
    state.accountCheck = checking
    return checking
  }

  /**
   * Feeds a sign-in reading into the instance's account state: a different account than the last
   * one moves the account generation on. Returns the reading's account identity, if it has one.
   */
  private noteAuth(record: InstanceRecord, reading: AuthReading): string | undefined {
    // The page shows what a turn's check found without waiting for the next probe.
    const state = this.probeState(record.instanceId)
    if (state.result && (state.result.auth.state !== reading.state || state.result.auth.subject !== reading.subject)) {
      state.result = { ...state.result, auth: reading }
      if (!state.result.timedOut) state.lastGood = state.result
      if (!this.stopped && !state.probing) this.changed(record.instanceId)
    }
    // Signed out: no account to share with another instance any more.
    if (reading.state === 'signed_out' || reading.state === 'expired') delete state.fingerprint
    return reading.state === 'signed_in' ? this.noteSubject(record, reading.subject) : undefined
  }

  /** Records the account `subject` names; a different one than last time moves the generation on. */
  private noteSubject(record: InstanceRecord, subject: string | undefined): string | undefined {
    if (!subject) return undefined
    this.probeState(record.instanceId).fingerprint = this.counters.accountFingerprint(subject)
    const accountId = this.counters.accountIdentity(record.env.homeId, subject)
    this.counters.noteAccount(record.instanceId, accountId)
    return accountId
  }

  private probeState(instanceId: string): ProbeState {
    const state = this.probes.get(instanceId) ?? {}
    this.probes.set(instanceId, state)
    return state
  }

  configuredProviderIds(): string[] {
    const ids: string[] = []
    for (const [instanceId, entry] of Object.entries(this.instanceMap.list())) {
      if (entry.driver === 'pi' || !entry.enabled) continue
      try {
        const record = this.record(instanceId)
        const llmProvider = legacyProviderForInstance(instanceId, entry)
        if (llmProvider && !this.isSignedOut(record) && record.runtime.configured() && !ids.includes(llmProvider)) ids.push(llmProvider)
      } catch {
        // An instance whose driver is missing offers nothing.
      }
    }
    return ids
  }

  // -- Turns ------------------------------------------------------------------------------------

  runSettled(runId: string): void {
    this.runCounters.settle(runId)
  }

  startTurn(spec: TurnSpec): TurnHandle {
    const record = this.turnRecord(spec.binding)
    let ref: ProviderRef | undefined
    let ended = false
    // One entry per attempt (the attempt id is unique; a duplicate never replaces a live entry).
    let key = spec.input.attemptId
    while (record.turns.has(key)) key = `${key}#${randomUUID()}`
    let finish: () => void = () => {}
    const entry: TurnEntry = {
      threadId: spec.input.threadId,
      cancel: new AbortController(),
      done: new Promise<void>((resolve) => { finish = resolve }),
      finish: () => finish()
    }
    record.turns.set(key, entry)
    const sink: TurnSink = {
      ...spec.sink,
      providerRef: (next) => {
        ref = next
        entry.ref = next
        spec.sink.providerRef(next)
        // A session that appears after the attempt was stopped is interrupted as soon as it is known.
        if (entry.cancel.signal.aborted && !entry.interrupted) {
          entry.interrupted = true
          void this.interruptOn(record, next, entry.threadId).catch((error) => this.warnStop(record, error))
        }
      }
    }
    record.active += 1
    const result = (async () => {
      let outcome: 'ok' | 'aborted' | 'failed' = 'failed'
      let minted: ReturnType<Harness['mintBridge']>
      // Count and spend limits travel as the run's budget; only a `hard` (and, for spend, `reserved`)
      // runtime passes admission with them. The record is taken before admission, so a first attempt
      // that is refused still leaves one.
      // A caller-given count scope (a bot activation's) records every request and tool call even
      // with no count limit, so a bot with no limits still shows what it did.
      const limits = budgetLimitsOf(spec.binding.policy) ?? (spec.counters ? {} : undefined)
      const counted = limits ? this.runCounters.acquire(spec.input.runId, limits, spec.counters, { laterAttempt: (spec.attemptOrdinal ?? 1) > 1, ...(spec.spend ? { spend: spec.spend } : {}) }) : undefined
      let signal = spec.input.signal
      try {
        // A bot policy runs only with its bot authority, from the turn's app context: the policy's
        // marker alone is not an authority, and a bot authority never rides on another policy.
        const botPolicy = spec.binding.policy.authority?.kind === 'bot'
        if (botPolicy !== Boolean(spec.app?.bot))
          throw harnessAppError({
            code: 'policy_unenforceable',
            message: botPolicy ? 'This bot turn has no bot authority, so it does not run.' : 'A bot authority needs its bot policy.',
            reason: botPolicy ? 'The binding names a bot authority that the turn does not carry.' : 'The turn carries a bot authority under a policy that is not for a bot.',
            missing: ['toolControl'],
            instanceId: spec.binding.instanceId
          })
        // A bot turn's runtime reads its policy facts again first: admission decides on a fresh reading.
        if (botPolicy) await this.refreshPolicyFacts(record.instanceId)
        // The display the agent's process starts with is the desktop's now, not the one Mousse started with.
        if (this.options.graphicalSession) applyGraphicalSession(record.env.env, await this.options.graphicalSession())
        await this.admitTurn(record, spec, entry)
        // Admission awaits; the fence is checked again right before the runtime is reached.
        this.refuseStopped(record, entry)
        signal = AbortSignal.any([spec.input.signal, entry.cancel.signal])
        // A wall-clock budget (a bot dispatch's deadline) stops the attempt when it runs out.
        const wallMs = spec.binding.policy.budget?.maxWallMs
        if (wallMs !== undefined) signal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, wallMs))])
        // The agent is given the model with its reasoning level attached (`modelSelection.ts`).
        let priorImageCount = countPriorTranscriptImages(spec.input.messages)
        const deliveryTarget = { driver: record.driver.kind, instanceId: record.instanceId, model: spec.binding.model }
        const preparedImages = spec.input.images?.length
          ? await prepareImagesForDelivery(
              spec.input.images,
              { ...deliveryTarget, priorImageCount, incomingImageCount: spec.input.images.length },
              this.imageDeliveryCache
            )
          : undefined
        if (preparedImages) {
          this.refuseStopped(record, entry)
          priorImageCount += preparedImages.length
        }
        const input: TurnInput = {
          ...spec.input,
          ...(preparedImages ? { images: preparedImages } : {}),
          model: agentModelId(spec.binding.model, spec.binding.effort),
          signal,
          ...(spec.session ? { session: spec.session } : {}),
          ...(spec.instructions ? { instructions: { ...spec.instructions } } : {})
        }
        minted = this.mintBridge(record, spec)
        const required = spec.app?.requiredTools ?? []
        if (required.length && !minted?.bridge.mcp)
          throw harnessAppError({
            code: 'policy_unenforceable',
            message: `This agent's tools (${required.join(', ')}) could not be connected for this run, so it did not start. Try again; if it keeps failing, restart Mousse.`,
            reason: "Mousse's tool server could not issue a credential for the turn.",
            missing: ['mcp'],
            instanceId: spec.binding.instanceId
          })
        // Approvals other than `ask` are answered by the turn's bridge: a turn without one would
        // ask the user after all, so it does not run. (`grants` under Full access is the permission
        // mode's own: the runtimes allow without asking, no bridge is needed.)
        const policy = spec.binding.policy
        if (!minted && policy.approvals !== 'ask' && !(policy.approvals === 'grants' && policy.permissionMode === 'full'))
          throw harnessAppError({
            code: 'policy_unenforceable',
            message: `This turn cannot refuse or pre-grant tool approvals on ${this.displayName(record)}: it has no turn bridge.`,
            reason: 'The turn has no app context, so nothing answers its permission requests.',
            instanceId: spec.binding.instanceId
          })
        // The definition authority comes only from the app context (one source for every tool).
        const base: AdapterHost = { ...spec.host }
        delete base.definition
        delete base.bot
        const host: AdapterHost = {
          ...base,
          prepareImages: base.prepareImages ?? (async (images) => {
            if (!images.length) return []
            // Reserve this batch's count synchronously before awaiting so overlapping steers see the updated total.
            const batchPrior = priorImageCount
            priorImageCount += images.length
            return await prepareImagesForDelivery(
              images,
              { ...deliveryTarget, priorImageCount: batchPrior, incomingImageCount: images.length },
              this.imageDeliveryCache
            )
          }),
          ...(minted ? { bridge: minted.bridge } : {}),
          ...(spec.app?.definition ? { definition: spec.app.definition } : {}),
          ...(spec.app?.bot ? { bot: spec.app.bot } : {}),
          ...(counted ? { budget: counted.budget } : {})
        }
        const turn = await record.runtime.adapter.startTurn(input, sink, spec.control, host)
        minted?.settle({ status: turn.aborted || signal.aborted ? 'aborted' : 'completed', ...(turn.drain ? { drain: turn.drain } : {}) })
        minted = undefined
        // The adapter ended because the instance was removed or turned off: the thread sees why.
        if (turn.aborted && this.cancelledByStop(spec, entry)) throw entry.cancel.signal.reason
        outcome = turn.aborted ? 'aborted' : 'ok'
        return turn
      } catch (error) {
        minted?.settle({ status: signal.aborted ? 'aborted' : 'failed' })
        if (this.cancelledByStop(spec, entry)) throw entry.cancel.signal.reason
        throw error
      } finally {
        counted?.release()
        ended = true
        record.turns.delete(key)
        record.active -= 1
        entry.completed = outcome === 'ok'
        // A turn that ended normally: its executable's version worked (a map compare; written only when it changed).
        if (outcome === 'ok') this.recordWorked(record.instanceId)
        this.stopNotice(record, entry)
        entry.finish()
        // A turn's `session/new` may have taught the runtime something; the next admission sees it.
        if (!record.retired) this.captureFacts(record)
        this.releaseRetired()
      }
    })()
    return {
      result,
      providerRef: () => ref,
      interrupt: async () => (ended || !ref ? 'not_active' : this.interruptOn(record, ref, spec.input.threadId))
    }
  }

  /** Whether a driver's runtime masks secrets in tool results before keeping them (`HarnessDriver.masksToolResults`). */
  masksToolResults(driver: HarnessDriverKind | undefined): boolean {
    return Boolean(driver && this.drivers.get(driver)?.masksToolResults)
  }

  // -- Single requests (`oneShot/`) ------------------------------------------------------------

  /**
   * The cache's view of an entry for admission (`oneShot/admission.ts`): nothing here starts or awaits a check, and no
   * runtime is built for an entry that has none yet.
   */
  private admissionEntry(instanceId: string): AdmissionEntry | undefined {
    const entry = this.instanceMap.get(instanceId)
    const driver = entry ? this.drivers.get(entry.driver) : undefined
    if (!entry || !driver) return undefined
    const record = this.records.get(instanceId)
    let config: InstanceConfig
    try {
      config = record?.config ?? driver.decodeConfig(entry.config, instanceId)
    } catch {
      return undefined
    }
    const probe = this.probes.get(instanceId)
    const version = probe?.lastGood?.binary?.version
    // The entry's models, read once for every model admitted on this view.
    let byId: Map<string, InstanceModel> | undefined
    const listed = (model: string): InstanceModel | undefined => {
      if (!byId) {
        try {
          byId = new Map(this.catalog.models(instanceId, { kind: 'device' }).map((each) => [each.id, each]))
        } catch {
          byId = new Map()
        }
      }
      return byId.get(model)
    }
    const label = this.labelOf(instanceId, driver)
    return {
      instanceId,
      label,
      enabled: entry.enabled,
      retired: Boolean(driver.retired?.(instanceId)),
      stopped: Boolean(record?.stopped),
      // Signed out in Mousse, or as the provider last reported it.
      signedOut: config.signedOutInMousse === true || probe?.lastGood?.auth.state === 'signed_out' || probe?.lastGood?.auth.state === 'expired',
      locked: config.profile === 'locked',
      // A check that ended with the program running: one that could not start it read no facts to admit on.
      checked: probe?.lastGood?.runs.state === 'yes',
      route: (model) => {
        if (!driver.oneShotRoute) return undefined
        const known = listed(model)
        // A model the entry lists as unable to run one (a Bedrock model, a Codex model on another route).
        if (known?.oneShot === false) return { refused: `${label} cannot run a single request on ${known.label || model}.` }
        return driver.oneShotRoute({ config, installedVersion: version, instanceId, model, ...(known ? { listed: known } : {}) })
      },
      model: (model) => ({ hidden: hidesModel(this.prefs.get(instanceId), model), local: Boolean(listed(model)?.local) }),
      identity: () => this.oneShotIdentity(instanceId, false)
    }
  }

  /**
   * What a single request is bound to: the runtime's build key, the executable and sign-in the last check saw, and when
   * its facts were read. `live` stats the executable now, so a program replaced since its check no longer matches.
   */
  private oneShotIdentity(instanceId: string, live: boolean): OneShotIdentity {
    const probe = this.probes.get(instanceId)
    // The program the last check read: its version check's, else the one the runtime reported its facts for.
    const probed = probe?.lastGood?.fingerprint ?? this.currentFacts(instanceId)?.binary
    const binary = live && probed ? fingerprintOf(probed.path) : probed
    const auth = probe?.lastGood?.auth as { credential?: string } | undefined
    return {
      instanceId,
      runtime: this.records.get(instanceId)?.key ?? '',
      ...(probed ? { executable: executableKey(binary) ?? 'gone' } : {}),
      // The kind of sign-in the check saw, the account generation, and the account itself when it is read.
      credential: `${auth?.credential ?? ''}|${this.counters.get(instanceId).accountGeneration}|${probe?.fingerprint ?? ''}`,
      ...(probe?.lastGood && probe.checkedAtMs !== undefined ? { facts: String(probe.checkedAtMs) } : {})
    }
  }

  private readonly admissionView: AdmissionView = { entry: (instanceId) => this.admissionEntry(instanceId) }

  /** `admit` on the cache, for any caller (`oneShot/admission.ts`). */
  admitOneShot(op: OneShotOp, binding: OneShotBinding): OneShotPlan | NotAdmitted {
    return admit(op, binding, this.admissionView)
  }

  admitsOneShot(instanceId: string, model: string): boolean {
    return isPlan(this.admitOneShot('thread_title', { kind: 'model', instanceId, model }))
  }

  /** A view that reads one entry once, for admitting many of its models in one pass (a listing, Automatic's index). */
  private entryView(instanceId: string): AdmissionView {
    const entry = this.admissionEntry(instanceId)
    return { entry: (id) => (id === instanceId ? entry : this.admissionEntry(id)) }
  }

  titleAdmitter(instanceId: string): (model: string) => boolean {
    const view = this.entryView(instanceId)
    return (model) => isPlan(admit('thread_title', { kind: 'model', instanceId, model }, view))
  }

  hasOneShotRoute(instanceId: string): boolean {
    const entry = this.instanceMap.get(instanceId)
    return Boolean(entry && this.drivers.get(entry.driver)?.oneShotRoute)
  }

  /** One model's title listing: held or best-effort when admitted, else unavailable with its reason. */
  private titleListingOf(instanceId: string, model: string, view: AdmissionView = this.admissionView): TitleModelListing {
    const admitted = admit('thread_title', { kind: 'model', instanceId, model }, view)
    if (!isPlan(admitted)) return { state: 'unavailable', reason: admitted.reason }
    const facts = routeFactsText(admitted.route.facts)
    return { state: admitted.label, route: admitted.route.id, ...(facts.length ? { facts } : {}), ...(admitted.runsAs ? { runsAs: admitted.runsAs } : {}) }
  }

  titleListing(saved?: Pick<ModelOverride, 'instanceId' | 'llmProvider' | 'model' | 'effort'>): TitleListing {
    const entries: TitleListingEntry[] = []
    for (const [instanceId, entry] of Object.entries(this.instanceMap.list())) {
      const driver = this.drivers.get(entry.driver)
      if (!driver) continue
      let models: InstanceModel[] = []
      try {
        models = this.catalog.models(instanceId, { kind: 'device' })
      } catch {
        // An entry whose models cannot be read is listed with its reason alone.
      }
      const label = this.listingLabel(instanceId, entry)
      const view = this.entryView(instanceId)
      const listing = models.filter((model) => !model.hidden).map((model) => ({ id: model.id, label: model.label, ...this.titleListingOf(instanceId, model.id, view) }))
      const whole = listing.length ? undefined : admit('thread_title', { kind: 'model', instanceId, model: 'default' }, view)
      const reason = !driver.oneShotRoute ? `${label} cannot run a single request.` : whole && !isPlan(whole) ? whole.reason : undefined
      entries.push({ instanceId, driver: entry.driver, label, models: listing, ...(reason ? { reason } : {}) })
    }
    return { entries, ...(saved ? { saved: this.savedTitleChoice(saved) } : {}) }
  }

  /** The saved title choice as a row of its own, with its exact reason, whatever the live listing has. */
  private savedTitleChoice(saved: Pick<ModelOverride, 'instanceId' | 'llmProvider' | 'model' | 'effort'>): TitleListingSaved | undefined {
    if (!saved.model?.trim() || (!saved.instanceId?.trim() && !saved.llmProvider?.trim())) return undefined
    let instanceId = saved.instanceId?.trim() || saved.llmProvider
    let model = saved.model
    try {
      const resolved = this.resolveStored(saved, { purpose: 'title' })
      instanceId = resolved.instanceId
      model = resolved.model
    } catch (error) {
      return { instanceId, model, label: model, state: 'unavailable', reason: error instanceof Error ? error.message : String(error) }
    }
    let label = model
    try {
      label = this.catalog.models(instanceId, { kind: 'device' }).find((each) => each.id === model)?.label || model
    } catch {
      // The model's id stands for its name.
    }
    return { instanceId, model, label, ...this.titleListingOf(instanceId, model) }
  }

  /** An entry's name in a listing, from its config, without building its runtime. */
  private listingLabel(instanceId: string, entry: ProviderInstanceConfig): string {
    const record = this.records.get(instanceId)
    if (record) return this.displayName(record)
    const name = (entry.config as { displayName?: unknown } | undefined)?.displayName
    if (typeof name === 'string' && name.trim()) return name.trim()
    return this.drivers.get(entry.driver)?.label ?? instanceId
  }

  /** The transport a plan runs on: the runtime's own (`DriverRuntime.oneShotTransport`). */
  private oneShotTransportOf(record: InstanceRecord, plan: OneShotPlan, request: OneShotRequest): OneShotTransport {
    const runtime = record.runtime
    const customModel = this.catalog.customModel(record.instanceId, plan.model)
    const spec = {
      model: agentModelId(plan.model, plan.effort),
      ...(customModel ? { customModel } : {}),
      ...(request.sessionKey ? { sessionKey: request.sessionKey } : {}),
      ...(request.task ? { task: request.task } : {}),
      ...(request.namingOrigin ? { namingOrigin: request.namingOrigin } : {})
    }
    if (!runtime.oneShotTransport) harnessFail('unsupported', `${this.displayName(record)} cannot run a single request.`, record.instanceId)
    return runtime.oneShotTransport(spec)
  }

  private supportsPromptImages(instanceId: string, modelId: string, mimeType?: string): boolean {
    const record = this.recordOrUndefined(instanceId)
    if (!record) return false
    // ACP transports (`acp`, `antigravity`) forward BMP/JPEG/PNG/WebP and drop GIF (`acpImageBlock`).
    if ((record.driver.kind === 'acp' || record.driver.kind === 'antigravity') && mimeType?.toLowerCase() === 'image/gif') return false
    const baseId = parseThinkingSuffixFromModelId(modelId).baseId
    const custom = this.prefs.get(instanceId).custom.find((model) => model.id === modelId || model.id === baseId)
    if (custom) return custom.capabilities.images
    if (record.driver.kind === 'pi' || record.driver.kind === 'codex' || record.driver.kind === 'opencode') {
      return findListedModel(record.runtime.models(), modelId)?.images === true
    }
    if (record.driver.kind === 'claude' || record.driver.kind === 'cursor' || record.driver.kind === 'antigravity') return true
    const prompt = this.currentFacts(instanceId)?.agentCapabilities?.promptCapabilities
    return typeof prompt === 'object' && prompt !== null && (prompt as { image?: unknown }).image === true
  }

  supportsOneShotImages(instanceId: string, modelId: string, images?: readonly ChatImageAttachment[]): boolean {
    const record = this.recordOrUndefined(instanceId)
    if (!record) return false
    // OpenCode's sealed one-shot uses `/generate`, which accepts only text prompts.
    if (record.driver.kind === 'opencode') return false
    if (images?.length) {
      return images.some((image) => typeof image?.mimeType === 'string' && this.supportsPromptImages(instanceId, modelId, image.mimeType))
    }
    return this.supportsPromptImages(instanceId, modelId)
  }

  async oneShot(request: OneShotRequest): Promise<{ text: string }> {
    let resolved: ResolvedTurnSelection
    try {
      resolved = this.resolveStored(request.selection, { purpose: request.purpose, ...(request.scope ? { scope: request.scope } : {}) })
    } catch (error) {
      throw asHarnessError(error, request.selection.instanceId ?? '')
    }
    const op = request.op ?? opOfTask(request.task)
    // An id the entry lists exactly (a local server's `phi3:medium`) is that model, never the model at a level.
    const exact = resolved.effort ? agentModelId(resolved.model, resolved.effort) : undefined
    const listsExact = exact !== undefined && (() => {
      try {
        return this.catalog.models(resolved.instanceId, { kind: 'device' }).some((model) => model.id === exact)
      } catch {
        return false
      }
    })()
    const model = listsExact ? exact! : resolved.model
    const effort = listsExact ? undefined : resolved.effort
    const binding: OneShotBinding = request.localThread
      ? { kind: 'local_thread', instanceId: resolved.instanceId, model, resident: request.localThread.resident }
      : { kind: 'model', instanceId: resolved.instanceId, model, ...(effort ? { effort } : {}) }
    const admitted = this.admitOneShot(op, binding)
    if (!isPlan(admitted)) {
      const code: HarnessErrorCode = admitted.notAdmitted === 'signed_out' ? 'signed_out' : admitted.notAdmitted === 'disabled' ? 'instance_disabled' : 'unsupported'
      throw harnessAppError({ code, reason: 'not_admitted', message: admitted.reason, instanceId: admitted.instanceId })
    }
    // A local thread's binding keeps the reasoning level the thread chose.
    const plan: OneShotPlan = binding.kind === 'local_thread' && effort ? Object.freeze({ ...admitted, effort }) : admitted
    const record = this.record(resolved.instanceId)
    if (record.stopped) throw this.stopError(record, record.stopped.reason)
    this.admissionGate(record)
    const candidateImages = record.driver.kind === 'acp' || record.driver.kind === 'antigravity'
      ? request.images?.filter((image) => typeof image?.mimeType === 'string' && image.mimeType.toLowerCase() !== 'image/gif')
      : request.images
    const boundedImages = candidateImages?.length && this.supportsOneShotImages(plan.instanceId, plan.model, candidateImages)
      ? boundOneShotImages(candidateImages)
      : []
    const images = boundedImages.length
      ? await prepareImagesForDelivery(
          boundedImages,
          { driver: record.driver.kind, instanceId: plan.instanceId, model: plan.model, oneShot: true },
          this.imageDeliveryCache
        )
      : []
    const text = await runPlan({
      plan,
      transport: this.oneShotTransportOf(record, plan, request),
      live: () => (this.instanceMap.get(plan.instanceId) ? this.oneShotIdentity(plan.instanceId, true) : undefined),
      fingerprint: (path) => fingerprintOf(path),
      label: this.displayName(record),
      system: request.system,
      prompt: request.prompt,
      ...(images.length ? { images } : {}),
      maxChars: request.maxChars,
      ...(request.deadlineMs !== undefined ? { deadlineMs: request.deadlineMs } : {}),
      ...(request.signal ? { signal: request.signal } : {})
    })
    return { text }
  }

  imageModels(instanceId: string): readonly ImageModelFacts[] {
    try {
      return this.record(instanceId).runtime.imageModels?.() ?? []
    } catch {
      // An unknown or turned-off entry makes no pictures.
      return []
    }
  }

  async generateImage(request: ImageRequestSpec & { instanceId: string; signal?: AbortSignal }): Promise<GeneratedImage> {
    let record: InstanceRecord
    try {
      record = this.record(request.instanceId)
    } catch (error) {
      throw asHarnessError(error, request.instanceId)
    }
    const runtime = record.runtime
    if (!runtime.generateImage || !(runtime.imageModels?.() ?? []).some((model) => model.id === request.model))
      harnessFail('model_unavailable', `${this.displayName(record)} does not offer ${request.model} for pictures.`, record.instanceId)
    if (record.stopped) throw this.stopError(record, record.stopped.reason)
    this.refuseRetired(record)
    this.admissionGate(record)
    return runtime.generateImage({ model: request.model, prompt: request.prompt, ...(request.shape ? { shape: request.shape } : {}) }, request.signal ?? new AbortController().signal)
  }

  /**
   * Runs a turn on its binding or not at all: the input names the binding's instance, model and
   * policy mode, the instance can enforce that policy, and its config, home and account are still
   * the ones the binding recorded (a retry or recovery after a change fails with `binding_stale`).
   * Then decides whether the thread's native session may be resumed.
   */
  private async admitTurn(record: InstanceRecord, spec: TurnSpec, entry: TurnEntry): Promise<void> {
    const { binding, previous, input } = spec
    // An attempt stopped before it got here never runs, and a turn admitted after the instance was
    // turned on again waits until the stops of the turn off before it (on any runtime of the
    // instance, replaced or not) have drained, so they cannot reach it.
    this.refuseStopped(record, entry)
    const draining = this.stopBarriers.get(record.instanceId)
    if (draining?.size) await Promise.all([...draining])
    this.refuseStopped(record, entry)
    // Every attempt (first, retry, recovery, continuation) of a retired instance, one signed out in
    // Mousse, or one on a version with a known problem, is refused; retired first, since signing in
    // again would not help.
    this.refuseRetired(record)
    this.admissionGate(record)
    if (input.instanceId !== binding.instanceId || input.model !== binding.model)
      harnessFail('protocol', `The turn names ${input.instanceId ?? 'no instance'}/${input.model} but its binding is ${binding.instanceId}/${binding.model}.`, binding.instanceId)
    // A stored binding runs on the policy it was made with, or not at all.
    if (binding.policyDigest !== undefined && binding.policyDigest !== policyDigest(binding.policy))
      harnessFail('protocol', 'The policy of this turn is not the one its binding was made with.', binding.instanceId)
    // The caps the binding froze (bindings from before snapshots, and snapshots of the deleted
    // in-process Pi loop, which no longer runs anything: the live ones).
    const caps = binding.caps && !loopCaps(binding.caps) ? binding.caps : this.recordCaps(record)
    // Token and spend limits also need the model's own facts (an output cap, a price).
    const spendModel = hasSpendLimit(binding.policy) ? record.runtime.spendModel?.(agentModelId(binding.model, binding.effort)) : undefined
    const enforceable = checkPolicy(caps, binding.policy, binding.instanceId, spendModel, this.policyOptions(record))
    if (!enforceable.ok) throw harnessAppError(enforceable.error)
    // The runtime takes its permission mode from the input: it must be the binding's.
    if (binding.policy.permissionMode !== undefined && input.permissionMode !== undefined && input.permissionMode !== binding.policy.permissionMode)
      harnessFail('protocol', `The turn runs in ${input.permissionMode} permission mode but its binding is ${binding.policy.permissionMode}.`, binding.instanceId)
    // An instance that approves tools itself runs only in Full access, on every dispatch of a run.
    const modeCheck = checkPermissionMode(caps, binding.policy, this.displayName(record), binding.instanceId)
    if (!modeCheck.ok) throw harnessAppError(this.withToolControlReason(record, modeCheck.error))
    // A definition's authority (roots, script rules, unattended policy, approvals), its own
    // instructions and a session of its own are honoured only by a runtime whose tools Mousse
    // controls exactly (PR 4 §4); any other refuses the turn, whatever its policy says.
    if (binding.policy.authority?.kind === 'definition') this.admitDefinition(spec, record)
    if ((spec.app?.definition || spec.instructions || spec.session === 'ephemeral') && toolControlLevel(caps) !== 'exact')
      throw harnessAppError({
        code: 'policy_unenforceable',
        message: `${this.displayName(record)} cannot hold an agent definition's workspace and tool limits yet.`,
        missing: ['toolControl'],
        instanceId: binding.instanceId
      })
    const stale = (what: string) => harnessFail('binding_stale', `This run started before ${what} of this provider changed, so it cannot continue on it. Send the message again.`, binding.instanceId)
    if (record.env.homeId !== binding.homeId) stale('the home')
    if (this.counters.get(binding.instanceId).configRevision !== binding.configRevision) stale('the settings')
    const binary = this.probes.get(binding.instanceId)?.lastGood?.fingerprint
    if (binding.binary && binary && !sameBinary(binding.binary, binary)) stale('the installed program')
    // The reading `bind` took for this binding serves its first dispatch; anything else reads again.
    const bound = this.boundAccounts.get(binding)
    this.boundAccounts.delete(binding)
    const accountId = bound ? bound.accountId : await this.currentAccount(record)
    if (this.counters.get(binding.instanceId).accountGeneration !== binding.accountGeneration ||
        (binding.accountId && accountId && accountId !== binding.accountId)) stale('the signed-in account')
    // A native session belongs to the home, account and config it was made with, and resumes only
    // when the account read now is the binding's: an account that cannot be read now may be another
    // one. Sessions from before bindings existed resume only in the user's own home.
    const verified = binding.accountId === undefined || accountId === binding.accountId
    // Only a session of the same kind of agent resumes: an id that once named another kind (a Grok CLI entry's) never
    // hands that session to this one.
    const resumable = previous !== undefined && previous.instanceId === binding.instanceId && previous.driver === binding.driver &&
      previous.homeId === binding.homeId && previous.configRevision === binding.configRevision &&
      previous.accountGeneration === binding.accountGeneration &&
      binding.accountId !== undefined && previous.accountId === binding.accountId && accountId === binding.accountId
    if (toolControlLevel(caps) === 'uncontrolled') this.toolControlNotice(record, input.threadId, previous)
    const moved = this.boundMoves.get(binding)
    if (moved) this.moveNotice(moved, record, input.threadId)
    // A definition turn has a session of its own: the thread's native session is not its to drop.
    if (binding.policy.authority?.kind === 'definition') return
    if (resumable || (!previous && binding.homeId === DEFAULT_HOME_ID && verified)) return
    try {
      record.runtime.forgetConversation?.(input.threadId)
    } catch (error) {
      console.warn('[harness] could not drop a native session', { instanceId: binding.instanceId, error: errorText(error) })
    }
  }

  /**
   * A turn admitted under an agent definition's authority carries that definition (PR 4 §6): a
   * definition or workflow origin, the registered authority the policy's digest names, the
   * definition's own instructions and a session of its own. Anything less is refused: a policy
   * marker alone never selects an unbudgeted path.
   */
  private admitDefinition(spec: TurnSpec, record: InstanceRecord): void {
    const { policy } = spec.binding
    const refuse = (what: string): never => {
      throw harnessAppError({
        code: 'policy_unenforceable',
        message: `This turn does not carry the agent definition it was admitted for (${what}), so it does not run.`,
        missing: ['toolControl'],
        instanceId: record.instanceId
      })
    }
    const origin = policy.origin ?? 'interactive'
    if (origin !== 'definition' && origin !== 'workflow') refuse('its origin')
    const authority = spec.app?.definition
    if (!authority) refuse('its authority')
    if (definitionAuthorityDigest(authority!) !== policy.authority?.digest) refuse('the authority its policy names')
    if (spec.session !== 'ephemeral' || spec.instructions?.placement !== 'replace') refuse('its instructions and a session of its own')
  }

  /** Why the entry controls fewer tools than its driver can, in words for the user (`HarnessDriver.toolControlReason`). */
  private toolControlReasonOf(record: InstanceRecord): string | undefined {
    return record.driver.toolControlReason?.(record.config, this.probes.get(record.instanceId)?.lastGood?.binary?.version, record.instanceId)
  }

  /** A refusal of a mode the entry cannot hold, with the reason its driver gives. */
  private withToolControlReason<T extends HarnessError>(record: InstanceRecord, error: T): T {
    const reason = this.toolControlReasonOf(record)
    return reason ? { ...error, message: `${reason} Set this thread to Full access or pick another agent.`, reason } : error
  }

  /** The first turn of a thread on an instance that approves tools itself says so, once. */
  private toolControlNotice(record: InstanceRecord, threadId: string, previous: ExecutionBinding | undefined): void {
    const key = `${threadId}|${record.instanceId}`
    if (previous?.instanceId === record.instanceId || this.toolNotices.has(key)) return
    this.toolNotices.add(key)
    try {
      this.liveHost?.notice?.(threadId, this.toolControlReasonOf(record) ?? `${this.displayName(record)} approves tools itself.`)
    } catch (error) {
      console.warn('[harness] notice failed', errorText(error))
    }
  }

  /**
   * A thread pinned to a moved entry continues on the agent; its history is handed over
   * (`history_injected`), and the thread is told once.
   */
  private moveNotice(moved: { from: string; model?: { from: string; to: string } }, record: InstanceRecord, threadId: string): void {
    const movedFrom = moved.from
    const key = `moved|${threadId}|${movedFrom}`
    if (this.toolNotices.has(key)) return
    this.toolNotices.add(key)
    const from = this.recordOrUndefined(movedFrom)
    // A pinned model the agent runs under another name, or not at all, is said.
    const model = moved.model ? ` It runs ${this.modelName(record.instanceId, moved.model.to)} instead of ${this.modelName(movedFrom, moved.model.from)}.` : ''
    try {
      this.liveHost?.notice?.(threadId, `${from ? this.displayName(from) : movedFrom} moved to ${this.displayName(record)}. This chat continues there with its history handed over.${model}`)
    } catch (error) {
      console.warn('[harness] notice failed', errorText(error))
    }
  }

  /**
   * The mode a turn asking for `requested` runs in on this instance: the modes it supports come from
   * its tool control and from what limits them right now (read at this moment, never cached with the
   * runtime facts, so an edit to the user's Claude settings applies to the next turn).
   */
  private resolvePermissionMode(record: InstanceRecord | undefined, caps: HarnessCaps, requested: PermissionMode, cwd?: string): { effective: EffectivePermissionMode; supported: PermissionMode[] } {
    const limits = record ? this.permissionLimitsOf(record, cwd) : undefined
    const supported = supportedPermissionModes(caps, limits)
    const agent = record ? this.displayName(record) : 'This provider'
    return { effective: effectivePermissionMode(requested, supported, { agent, ...(limits ? { limits } : {}) }), supported }
  }

  previewPermissionMode(resolved: ResolvedTurnSelection, requested: PermissionMode, cwd?: string | null): EffectivePermissionMode {
    const record = this.recordOrUndefined(resolved.instanceId)
    return this.resolvePermissionMode(record, record ? this.recordCaps(record) : resolved.caps, requested, cwd ?? undefined).effective
  }

  /** What limits the instance's permission modes right now; a runtime that reports nothing is unlimited. */
  private permissionLimitsOf(record: InstanceRecord, cwd?: string): PermissionLimits | undefined {
    try {
      return record.runtime.permissionLimits?.(cwd)
    } catch (error) {
      console.warn('[harness] could not read permission limits', { instanceId: record.instanceId, error: errorText(error) })
      return undefined
    }
  }

  /** Whether the instance's turns may keep the prompt cache for an hour; absent for a runtime that has no such choice. */
  private promptCacheHourOf(record: InstanceRecord): PromptCacheHour | undefined {
    try {
      return record.runtime.promptCacheHour?.()
    } catch (error) {
      console.warn('[harness] could not read the prompt cache lifetime', { instanceId: record.instanceId, error: errorText(error) })
      return undefined
    }
  }

  /** Capabilities of a record's instance at its last known version and current runtime facts. */
  private recordCaps(record: InstanceRecord): HarnessCaps {
    return record.driver.caps(record.config, this.probes.get(record.instanceId)?.lastGood?.binary?.version, this.currentFacts(record.instanceId), record.instanceId)
  }

  /** A native cancel with the gateway's deadline: past it the runtime's processes are killed. */
  private interruptOn(record: InstanceRecord, ref: ProviderRef, threadId?: string): Promise<'interrupted' | 'not_active'> {
    const runtime = record.runtime
    return interruptWithDeadline({
      interrupt: (target) => runtime.adapter.interrupt(target),
      ...(runtime.terminate ? { terminate: (target: ProviderRef) => runtime.terminate!(target) } : {}),
      ...(runtime.forgetConversation ? { forgetConversation: (id: string) => runtime.forgetConversation!(id) } : {})
    }, ref, { ...(threadId ? { threadId } : {}) })
  }

  /** The typed error a thread sees when its instance was removed or turned off. */
  private stopError(record: InstanceRecord, reason: StopReason): unknown {
    return reason === 'removed'
      ? harnessAppError({ code: 'instance_unknown', message: `${this.displayName(record)} was removed from Mousse.`, instanceId: record.instanceId })
      : harnessAppError({ code: 'instance_disabled', message: `${this.displayName(record)} was turned off on this device.`, instanceId: record.instanceId })
  }

  /** Throws when the attempt was stopped, or when the instance is removed or off and nothing has lifted that. */
  private refuseStopped(record: InstanceRecord, entry: TurnEntry): void {
    if (entry.cancel.signal.aborted) throw entry.cancel.signal.reason
    if (record.stopped) throw this.stopError(record, record.stopped.reason)
  }

  /** The attempt ended because the instance was stopped, not because its own caller stopped it. */
  private cancelledByStop(spec: TurnSpec, entry: TurnEntry): boolean {
    return entry.cancel.signal.aborted && !spec.input.signal.aborted
  }

  private warnStop(record: InstanceRecord, error: unknown): void {
    console.warn('[harness] could not stop a turn', { instanceId: record.instanceId, error: errorText(error) })
  }

  /** Tells the attempt's thread why it stopped, once. */
  private stopNotice(record: InstanceRecord, entry: TurnEntry): void {
    if (entry.noticed || entry.completed || !entry.stoppedFor) return
    entry.noticed = true
    const name = this.displayName(record)
    const text = entry.stoppedFor === 'removed'
      ? `${name} was removed from Mousse; this chat was stopped. Choose another model to continue.`
      : `${name} was turned off on this device; this chat was stopped. Choose another model to continue.`
    try {
      this.liveHost?.notice?.(entry.threadId, text)
    } catch (error) {
      console.warn('[harness] notice failed', errorText(error))
    }
  }

  /**
   * Stops what runs on an instance that was removed or turned off, on its current runtime and on
   * every older one still finishing turns. Phase 1 is synchronous: the fence goes up and every
   * attempt is cancelled before anything is awaited, so no attempt can pass admission or reach the
   * runtime however long the stops take, nor be revived by turning the instance on again. Phase 2
   * awaits the runtime's own stops; `stopBarriers` holds them per instance, and a turn admitted later
   * waits for them whatever became of the runtime that was stopped.
   */
  private stopTurns(instanceId: string, current: InstanceRecord | undefined, reason: StopReason): Promise<void> {
    const records = [...new Set([...(current ? [current] : []), ...[...this.retired].filter((record) => record.instanceId === instanceId)])]
    const stops: Array<{ record: InstanceRecord; entry: TurnEntry }> = []
    for (const record of records) {
      record.stopped = { reason }
      for (const entry of record.turns.values()) {
        // An attempt a disable already stopped is being drained by that disable.
        if (entry.cancel.signal.aborted) continue
        entry.stoppedFor = reason
        entry.cancel.abort(this.stopError(record, reason))
        stops.push({ record, entry })
      }
    }
    const drain = (async () => {
      await Promise.all(stops.map(async ({ record, entry }) => {
        let stopped = false
        let interrupted = false
        try {
          stopped = (await record.runtime.adapter.stopThread?.(entry.threadId)) === 'stopped'
        } catch (error) {
          this.warnStop(record, error)
        }
        const ref = entry.ref
        if (ref && !entry.interrupted) {
          entry.interrupted = true
          try {
            interrupted = (await this.interruptOn(record, ref, entry.threadId)) === 'interrupted'
          } catch (error) {
            this.warnStop(record, error)
          }
        }
        // The notice follows the result, and only when the runtime really stopped or the attempt ended with the stop.
        if (stopped || interrupted) void entry.done.then(() => this.stopNotice(record, entry))
      }))
    })()
    // Registered in the same turn of the event loop as phase 1, before any attempt can be admitted.
    let barriers = this.stopBarriers.get(instanceId)
    if (!barriers) this.stopBarriers.set(instanceId, (barriers = new Set()))
    const held = barriers
    held.add(drain)
    void drain.finally(() => {
      held.delete(drain)
      if (!held.size && this.stopBarriers.get(instanceId) === held) this.stopBarriers.delete(instanceId)
    })
    return drain
  }

  async childPreflight(instanceId: string, context: ChildPreflightContext): Promise<ChildPreflight> {
    const record = this.record(instanceId, { allowDisabled: true })
    return (await record.runtime.adapter.childPreflight?.(context)) ?? null
  }

  async interrupt(ref: ProviderRef): Promise<'interrupted' | 'not_active'> {
    const record = this.refRecord(ref)
    return record ? this.interruptOn(record, ref) : 'not_active'
  }

  async forkSession(ref: ProviderRef, atTurnOrdinal: number, target?: { threadId: string }): Promise<ProviderRef | null> {
    const adapter = this.refRecord(ref)?.runtime.adapter
    return adapter?.forkSession ? adapter.forkSession(ref, atTurnOrdinal, target) : null
  }

  standaloneWorkspace(instanceId: string, threadId: string): string | undefined {
    return this.recordOrUndefined(instanceId)?.runtime.adapter.standaloneWorkspace?.(threadId)
  }

  /**
   * Every configured instance, turned off or not used yet since the start: a thread that switched agents has a folder on
   * each it ran on. The folders come from paths alone (`HarnessDriver.standaloneWorkspaces`): no runtime is built, so an
   * entry whose config does not decode, or whose runtime this build lacks, loses its folders too and never holds the
   * delete. A removed entry whose own folder could not be removed is no longer listed: its state folder, still on disk
   * under `harness/`, is searched with every driver's places, since nothing says which made it. An entry of a kind this
   * build has no driver for is searched the same way. Each folder goes through `removeOwnedEntry`, so
   * nothing outside the profile goes with it: a link on its way is refused, and reported. Only removing can fail, and a
   * file another program holds is a failure that clears: the delete's next pass tries again.
   */
  async releaseStandaloneWorkspaces(threadId: string): Promise<void> {
    const profileHome = this.options.profileHome
    const folders = new Set<string>()
    const listed = new Set<string>()
    for (const [instanceId, entry] of Object.entries(this.instanceMap.list())) {
      let stateDir: string
      try {
        stateDir = instanceStateDir(profileHome, instanceId)
      } catch (error) {
        // An id that names no folder of its own has none to remove; it never runs either.
        console.warn('a provider entry with no folder of its own was skipped', { instanceId, error: errorText(error) })
        continue
      }
      const driver = this.drivers.get(entry.driver)
      if (!driver) continue
      listed.add(stateDir)
      for (const folder of driver.standaloneWorkspaces?.({ profileHome, stateDir }, threadId) ?? []) folders.add(folder)
    }
    // State folders no listed entry owns: a removed one's that could not be removed, or one of a kind this build lacks.
    const harness = join(profileHome, 'harness')
    for (const child of await readdir(harness, { withFileTypes: true }).catch(() => [])) {
      const stateDir = join(harness, child.name)
      if (!child.isDirectory() || listed.has(stateDir)) continue
      for (const driver of this.drivers.values())
        for (const folder of driver.standaloneWorkspaces?.({ profileHome, stateDir }, threadId) ?? []) folders.add(folder)
    }
    const left: string[] = []
    let code: string | undefined
    for (const folder of folders) {
      try {
        const removed = await removeOwnedEntry(profileHome, folder)
        if (removed.result === 'refused') console.warn('a deleted thread\'s working folder was left: a link is on its way', { reason: removed.reason })
      } catch (error) {
        left.push(`${folder}: ${errorText(error)}`)
        // A locked or protected file keeps its code, so the delete reports it as one.
        const failed = (error as { code?: unknown } | null)?.code
        if (typeof failed === 'string' && /^E[A-Z]+$/.test(failed)) code ??= failed
      }
    }
    if (left.length) throw Object.assign(new Error(`The working folder of a deleted thread could not be removed yet (${left.join('; ')}).`), code ? { code } : {})
  }

  hasLiveProcess(threadId: string): boolean {
    for (const record of this.records.values()) if (record.runtime.adapter.hasLiveProcess?.(threadId)) return true
    return false
  }

  releaseBotProcess(threadId: string): boolean {
    let released = false
    for (const record of this.records.values()) {
      try {
        if (record.runtime.adapter.releaseBotProcess?.(threadId)) released = true
      } catch (error) {
        console.warn("a bot's warm process could not be closed", { threadId, error: error instanceof Error ? error.message : String(error) })
      }
    }
    return released
  }

  async stopThread(threadId: string, instanceId?: string, waitForExit = false): Promise<'stopped' | 'not_active'> {
    const records = [...this.records.entries()].filter(([id]) => instanceId === undefined || id === instanceId).map(([, record]) => record)
    const results = await Promise.allSettled(records.map(({ runtime: { adapter } }) =>
      waitForExit && adapter.stopThreadAndWait ? adapter.stopThreadAndWait(threadId) : adapter.stopThread?.(threadId)))
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (results.some((result) => result.status === 'fulfilled' && result.value === 'stopped')) return 'stopped'
    if (failed) throw failed.reason
    return 'not_active'
  }

  async stopBackgroundTask(threadId: string, taskId: string): Promise<'stopped' | 'not_active'> {
    // A runtime replaced by a settings change keeps running what it started: its tasks are stopped there.
    const results = await Promise.allSettled([...this.records.values(), ...this.retired].map((record) => record.runtime.adapter.stopBackgroundTask?.(threadId, taskId)))
    if (results.some((result) => result.status === 'fulfilled' && result.value === 'stopped')) return 'stopped'
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failed) throw failed.reason
    return 'not_active'
  }

  stopNativeHelpers(instanceId: string, threadId: string, tasks: ReadonlyArray<{ callId: string; taskId?: string }>): Promise<void> | undefined {
    return this.recordOrUndefined(instanceId)?.runtime.adapter.stopNativeHelpers?.(threadId, tasks)
  }

  async stopNativeHelper(instanceId: string, hostThreadId: string, agentId: string): Promise<'stopped' | 'not_active' | 'unsupported'> {
    const adapter = this.recordOrUndefined(instanceId)?.runtime.adapter
    if (!adapter?.stopNativeHelper) return 'unsupported'
    return adapter.stopNativeHelper(hostThreadId, agentId)
  }

  async compactConversation(request: NativeCompactRequest): Promise<boolean> {
    const record = this.recordOrUndefined(request.instanceId)
    const runtime = record?.runtime
    return runtime?.compactConversation ? runtime.compactConversation(request) : false
  }

  forgetConversation(request: { threadId: string; instanceId: string }): void {
    this.recordOrUndefined(request.instanceId)?.runtime.forgetConversation?.(request.threadId)
  }

  /**
   * Only the instances the thread's runs recorded (`refs`; a ref from before instances is mapped by its provider), each
   * with the session ids of its runs: an instance the thread never ran on holds nothing of it, and its runtime is not built
   * for nothing. An instance whose runtime cannot be built (removed since, or this build cannot run it) is skipped, said
   * once: nothing here can reach what it kept.
   */
  runsIncognito(driver: string): boolean {
    return this.drivers.get(driver as HarnessDriverKind)?.incognito === true
  }

  async forgetDeletedThread(threadId: string, refs: readonly ProviderRef[]): Promise<void> {
    const sessions = new Map<string, Set<string>>()
    for (const ref of refs) {
      let instanceId = ref.instanceId
      if (!instanceId) {
        try { instanceId = this.instanceMap.instanceIdOf({ llmProvider: ref.provider }) } catch { continue }
      }
      if (!instanceId) continue
      const ids = sessions.get(instanceId) ?? new Set<string>()
      if (ref.sessionId) ids.add(ref.sessionId)
      sessions.set(instanceId, ids)
    }
    const left: string[] = []
    let code: string | undefined
    for (const [instanceId, ids] of sessions) {
      const runtime = this.recordOrUndefined(instanceId)?.runtime
      if (!runtime) {
        console.warn('what a deleted thread left on a provider entry that cannot start was left', { instanceId, sessions: ids.size })
        continue
      }
      try {
        if (runtime.forgetThread) await runtime.forgetThread(threadId, [...ids])
        else runtime.forgetConversation?.(threadId)
      } catch (error) {
        left.push(`${instanceId}: ${errorText(error)}`)
        const failed = (error as { code?: unknown } | null)?.code
        if (typeof failed === 'string' && /^E[A-Z]+$/.test(failed)) code ??= failed
      }
    }
    if (left.length) throw Object.assign(new Error(`The agents' sessions of a deleted thread could not all be removed yet (${left.join('; ')}).`), code ? { code } : {})
  }

  warm(instanceId: string, threadId?: string): void {
    try {
      this.recordOrUndefined(instanceId)?.runtime.warm?.(threadId)
    } catch {
      // A head start only: the turn meets whatever went wrong.
    }
  }

  setLiveHost(host: LiveProcessHost | null): void {
    this.liveHost = host
    for (const record of this.records.values()) record.runtime.setLiveHost?.(host)
  }

  setMcpAttachment(provider: McpAttachmentProvider | null): void {
    this.mcp = provider
  }

  /**
   * The turn's bridge (PR 2 §2 `TurnBridge`, the orchestrator's former `mcpFor`): a bearer under the
   * driver's turn binding when the instance can attach the Mousse MCP server, the instruction texts,
   * and the settle that ends the turn for the bearer (the drained-turn check, then in-flight calls
   * abort). A bearer that cannot be minted leaves the turn without Mousse tools; `startTurn` then
   * refuses a turn that requires them (`TurnAppContext.requiredTools`).
   */
  private mintBridge(record: InstanceRecord, spec: TurnSpec): { bridge: TurnBridge; settle(settlement: TurnSettlement): void } | undefined {
    const app = spec.app
    if (!app) return undefined
    const { binding, input } = spec
    const caps = this.recordCaps(record)
    // The MCP relay, when the driver can attach it and the user left it on for this runtime. A definition turn never
    // attaches it. A bot's turn attaches it only when its work was offered the owner's MCP tools (its grant holds
    // them): the relay then lists just those and holds every call to the bot's grant, whatever the relay settings of
    // the owner's own threads; nobody is asked.
    const botRelay = Boolean(app.bot?.mcpTools?.length) && binding.policy.authority?.kind === 'bot' && !app.definition
    const relayGrant = record.driver.relay && (botRelay || (app.relay && app.relay.runtimes[record.driver.kind as McpRelayRuntime] === true && !app.bot && !app.definition && binding.policy.authority?.kind !== 'bot'))
      ? { approvals: record.driver.relay.approvals }
      : undefined
    // What the server's tool list depends on, apart from the bearer: the caller's policy, a level other than the default,
    // and the thread's capability revision.
    const listParts = [
      ...(binding.policyDigest ? [binding.policyDigest] : []),
      ...(app.accessLevel && app.accessLevel !== 'lineage' ? [`access:${app.accessLevel}`] : []),
      ...(app.capabilityRevision ? [`caps:${app.capabilityRevision}`] : [])
    ]
    let attachment: { url: string; token: string; tokenHash: string; relayUrl: string } | null = null
    if (app.mcpEligible && this.mcp && mcpAttachable(caps)) {
      try {
        attachment = this.mcp.bearerForTurn({
          threadId: input.threadId,
          instanceId: binding.instanceId,
          runId: input.runId,
          accessLevel: app.accessLevel,
          binding: record.driver.mcpTurnBinding ?? 'rotate',
          ...(relayGrant ? { relay: relayGrant } : {}),
          // A new runtime, a new epoch: driver, home, signed-in account and settings, and a caller's
          // policy (a narrower grant must not keep the tool list of the last one). So is a different agent
          // access level (SPEC §15.1): a runtime caches its tool list, so it takes the new level with a new
          // bearer. The default level adds nothing, so a profile that never sets one is unchanged. So is a new
          // capability revision: the list the thread holds changed, and no runtime is told so mid-epoch.
          generation: [binding.driver, binding.homeId, binding.accountGeneration, binding.configRevision, ...listParts].join('|')
        })
      } catch (error) {
        console.warn('Mousse MCP credential could not be minted; the turn runs without Mousse tools', {
          runId: input.runId,
          error: errorText(error)
        })
      }
    }
    const mcp = this.mcp
    // A bot's relay lists the tools its turn was offered: their names are its revision.
    const relay = attachment && relayGrant && (app.relay || botRelay)
      ? { url: attachment.relayUrl, revision: botRelay ? botRelayRevision(app.bot!) : app.relay!.revision }
      : undefined
    const texts = app.instructions(attachment !== null, relay !== undefined)
    // A runtime that keeps its process for a bearer renewed in place starts a new one when this changes, since it would
    // keep offering a tool the list dropped.
    const tools = listParts.join('|')
    return {
      bridge: {
        mcp: attachment ? { url: attachment.url, token: attachment.token, ...(tools ? { tools } : {}), ...(relay ? { relay } : {}) } : null,
        turnToken: app.turnToken,
        sessionInstructions: texts.sessionInstructions,
        turnPreamble: texts.turnPreamble,
        ...(app.skillsSnapshot ? { skillsSnapshot: app.skillsSnapshot } : {}),
        ...(binding.policy.tools ? { toolPolicy: binding.policy.tools } : {}),
        userMcp: record.driver.userMcp ?? 'native',
        ...(app.threadCatalogue ? { threadCatalogue: true as const, catalogueOff: app.instructions(attachment !== null, relay !== undefined, false) } : {}),
        // `never`: nobody answers, so every permission request is denied without asking.
        permission: binding.policy.approvals === 'never' ? refusingPrompter() : questionsPrompter(this.options.questions)
      },
      settle: (settlement) => {
        if (!attachment || !mcp) return
        try {
          mcp.turnEnded({ threadId: input.threadId, runId: input.runId, tokenHash: attachment.tokenHash, settlement })
        } catch (error) {
          console.warn('Mousse MCP turn end failed', { threadId: input.threadId, error: errorText(error) })
        }
      }
    }
  }

  inFlightContinuation(threadId: string): { id: string; discarded: boolean } | undefined {
    for (const record of this.records.values()) {
      const flight = record.runtime.inFlightContinuation?.(threadId)
      if (flight) return flight
    }
    return undefined
  }

  hasContinuation(threadId: string, id?: string): boolean {
    for (const record of this.records.values()) if (record.runtime.hasContinuation?.(threadId, id)) return true
    return false
  }

  discardContinuations(threadId: string, id?: string): void {
    for (const record of this.records.values()) record.runtime.discardContinuations?.(threadId, id)
  }

  /** The runtime of a turn's binding. A binding made on the retired bare route runs nowhere. */
  private turnRecord(binding: ExecutionBinding): InstanceRecord {
    if (onRetiredBareRoute(binding.instanceId))
      harnessFail('binding_stale', 'This run started on a route Mousse no longer has, so it cannot continue. Send the message again.', binding.instanceId)
    return this.record(binding.instanceId, { allowDisabled: true })
  }

  /**
   * The runtime a provider ref belongs to; undefined for a ref made on the retired bare route, or
   * one naming no instance and no provider: nothing of it can still be running.
   */
  private refRecord(ref: ProviderRef): InstanceRecord | undefined {
    if (onRetiredBareRoute(ref.instanceId) || (!ref.instanceId?.trim() && !ref.provider?.trim())) return undefined
    const resolved = this.resolveStored({ instanceId: ref.instanceId, llmProvider: ref.provider, model: ref.model ?? '' }, { purpose: 'turn', allowDisabled: true })
    return this.record(resolved.instanceId, { allowDisabled: true })
  }

  // -- Records ----------------------------------------------------------------------------------

  /** The instance's record, (re)built when its driver, revision or home changed. */
  private record(instanceId: string, options: { allowDisabled?: boolean } = {}): InstanceRecord {
    let resolved
    try {
      resolved = this.instanceMap.resolve(instanceId, { allowDisabled: true })
    } catch (error) {
      throw asHarnessError(error, instanceId)
    }
    if (!resolved.entry.enabled && !options.allowDisabled)
      harnessFail('instance_disabled', `Provider instance "${instanceId}" is disabled. Enable it or choose another model.`, instanceId)
    const current = this.records.get(instanceId)
    const driver = this.drivers.get(resolved.entry.driver)
    if (!driver) return harnessFail('unsupported', `No driver for ${resolved.entry.driver} (instance ${instanceId}).`, instanceId)
    const config = driver.decodeConfig(resolved.entry.config, instanceId)
    const key = recordKey(driver, this.counters.get(instanceId).configRevision, config)
    if (current && current.key === key) {
      current.entry = resolved.entry
      current.config = config
      return current
    }
    if (current) this.retire(current)
    const next = this.build(instanceId, resolved.entry)
    // A new runtime of an instance that is turned off stays fenced until it is turned on.
    if (current?.stopped) next.stopped = current.stopped
    return next
  }

  /**
   * A model's name as notices say it: the name the instance lists it under (hidden models
   * included), else the one a custom model was given, else the last name a listing gave it, else
   * a name made from its id. Never the stored string with its level.
   */
  modelName(named: string, model: string): string {
    const instanceId = this.namedInstance(named)
    const listed = findListedModel(this.recordOrUndefined(instanceId)?.runtime.models() ?? [], model)
    const { modelId } = modelChoiceOf({ provider: instanceId, model })
    const label = listed?.label?.trim() || findListedModel(this.prefs.get(instanceId).custom, model)?.label || this.names.get(instanceId)[modelId]
    return modelChoiceOf({ provider: instanceId, model }, label).name
  }

  reasoningLevel(named: string, model: string, effort?: string): string | undefined {
    const listed = findListedModel(this.recordOrUndefined(this.namedInstance(named))?.runtime.models() ?? [], model)
    const levels = listed?.efforts ?? []
    if (effort && (effort === 'off' || !levels.length || levels.includes(effort))) return effort
    return listed?.defaultEffort && levels.includes(listed.defaultEffort) ? listed.defaultEffort : undefined
  }

  providerName(named: string): string {
    const record = this.recordOrUndefined(this.namedInstance(named))
    if (!record) return named
    if (record.entry.driver === 'pi') {
      const providerId = piProviderIdOf(record.instanceId) ?? record.instanceId
      return this.options.piDisplayName?.(providerId) ?? providerId
    }
    return record.driver.label
  }

  /** The instance an instance id or a provider name means: callers holding only a provider name (older selections, a default set by provider) get its instance. */
  private namedInstance(named: string): string {
    try {
      if (!this.instanceMap.get(named)) return this.instanceMap.instanceIdOf({ llmProvider: named }) || named
    } catch {
      // Unknown either way: the name is used as it is.
    }
    return named
  }

  /** The names listings gave models the instance does not list now, for a selection that still names one. */
  private unlistedNames(instanceId: string, entries: readonly InstanceModel[]): Record<string, string> | undefined {
    const listed = new Set(entries.map((entry) => entry.id))
    const names = Object.entries(this.names.get(instanceId)).filter(([id]) => !listed.has(id))
    return names.length ? Object.fromEntries(names) : undefined
  }

  private recordOrUndefined(instanceId: string): InstanceRecord | undefined {
    try {
      return this.record(instanceId, { allowDisabled: true })
    } catch {
      return undefined
    }
  }

  private build(instanceId: string, entry: ProviderInstanceConfig): InstanceRecord {
    const driver = this.drivers.get(entry.driver)
    if (!driver) return harnessFail('unsupported', `No driver for ${entry.driver} (instance ${instanceId}).`, instanceId)
    const config = driver.decodeConfig(entry.config, instanceId)
    const builtIn = isBuiltInInstance(instanceId, entry.driver)
    const stateDir = instanceStateDir(this.options.profileHome, instanceId)
    const revision = this.counters.get(instanceId).configRevision
    const home = this.homeFor(driver, config, instanceId)
    // The entry's telemetry switch: set last on every process it starts (Settings → Providers).
    const enforced = telemetryEnforced(driver, config, home)
    const env = instanceEnv({
      instanceId,
      driver: entry.driver,
      configRevision: revision,
      ...(home ? { home } : {}),
      searchPath: this.searchPath,
      ...(enforced?.env ? { enforced: enforced.env } : {}),
      ...(enforced?.args ? { enforcedArgs: enforced.args } : {})
    })
    const record: InstanceRecord = {
      instanceId,
      entry,
      driver,
      config,
      builtIn,
      key: recordKey(driver, revision, config),
      env,
      active: 0,
      turns: new Map(),
      runtime: undefined as unknown as DriverRuntime
    }
    record.runtime = driver.create({
      instanceId,
      builtIn,
      config,
      env,
      profileHome: this.options.profileHome,
      installationHome: this.options.installationHome,
      stateDir,
      questions: this.options.questions,
      findBinary: () => this.findBinary(record),
      changed: () => this.changed(instanceId),
      signedOut: () => this.signedOutInMousse(instanceId),
      saveLaunch: async (patch) => void (await this.configure(instanceId, patch))
    })
    record.runtime.setLiveHost?.(this.liveHost)
    this.records.set(instanceId, record)
    return record
  }

  /** The CLI an instance would find without an override; the vendor services use it for their lookup. */
  findBinaryFor(instanceId: string): string | undefined {
    const record = this.recordOrUndefined(instanceId)
    return record ? this.findBinary(record) : undefined
  }

  /** The CLI an instance would find on PATH (inherited, `~/.local/bin`, then the login shell's). */
  private findBinary(record: InstanceRecord): string | undefined {
    if (record.runtime?.pinned) return record.runtime.managed?.()?.path
    if (!record.driver.binaryNames.length) return undefined
    return findOnPath(record.driver.binaryNames, { env: record.env.env, searchPath: [...this.searchPath, ...(record.env.driverSearchPath ?? [])] })
  }

  /** A replaced runtime stops once the turns running on it end; their work is never rebound. */
  private retire(record: InstanceRecord): void {
    record.retired = true
    this.retired.add(record)
    this.releaseRetired()
  }

  private releaseRetired(): void {
    for (const record of this.retired) {
      if (record.active > 0) continue
      this.retired.delete(record)
      const stopped = this.stopRuntime(record)
      // A removed instance's files wait for its processes to exit.
      const removal = this.removals.get(record.instanceId)
      if (stopped && removal) {
        removal.pending += 1
        void stopped.then(() => {
          removal.pending -= 1
          this.deleteRemoved()
        }, () => undefined)
      }
    }
    this.deleteRemoved()
  }

  /**
   * Deletes Mousse's own state of a removed instance once nothing uses it: no runtime of the
   * instance (the last one or one a reconfiguration replaced) runs a turn, and no check or
   * operation of it is still running. A private home, and the sign-in in it, is kept (`removeStateDir`).
   */
  private deleteRemoved(): void {
    for (const [instanceId, removal] of this.removals) {
      if (removal.pending > 0) continue
      if ([...this.retired].some((record) => record.instanceId === instanceId)) continue
      if ([...this.operations.values()].some((operation) => operation.started.instanceId === instanceId)) continue
      this.removals.delete(instanceId)
      try {
        removeStateDir(removal.dir)
      } catch (error) {
        // A re-added instance never reuses a directory left behind (`add`).
        console.warn('[harness] could not delete the files of a removed instance', { instanceId, error: errorText(error) })
      }
    }
  }

  // -- Snapshots and probes ---------------------------------------------------------------------

  async snapshots(scope: ProviderScope): Promise<InstanceSnapshot[]> {
    const ids = Object.keys(this.instanceMap.list())
    this.refreshLatest(ids)
    // The Providers page waits only for checks that never ran; a retry arrives as an event.
    await this.awaitFirstChecks(ids, { waitForRetry: false })
    return ids.flatMap((instanceId) => {
      try {
        return [this.snapshot(instanceId, scope)]
      } catch {
        return []
      }
    })
  }

  cachedSnapshots(scope: ProviderScope): InstanceSnapshot[] {
    return Object.keys(this.instanceMap.list()).flatMap((instanceId) => {
      try {
        return [this.snapshot(instanceId, scope)]
      } catch {
        return []
      }
    })
  }

  isEnabledInScope(instanceId: string, scope: ProviderScope): boolean {
    const entry = this.instanceMap.list()[instanceId]
    return Boolean(entry) && entry!.enabled
  }

  /**
   * Starts the check of every enabled instance whose result is due, and waits for the first check
   * of each one never checked (each phase has a hard deadline). Later refreshes run in the
   * background and arrive as `providers.snapshots` events.
   */
  private async awaitFirstChecks(ids: readonly string[], options: { waitForRetry: boolean }): Promise<void> {
    const entries = this.instanceMap.list()
    const firstChecks: Array<Promise<void>> = []
    for (const instanceId of ids) {
      if (!entries[instanceId]?.enabled) continue
      const state = this.probes.get(instanceId)
      const neverChecked = !state?.result
      // A first check that timed out answered nothing: it is retried once on the next read (not
      // after the probe TTL), and only the model listing waits for that retry. After a second
      // timeout the instance is left to its TTL, so a check that keeps hanging holds up no read.
      const retry = !neverChecked && state!.result!.timedOut === true && !state!.lastGood && !state!.firstRetried && !state!.probing
      const due = neverChecked || retry || !state?.checkedAtMs || this.now() - state.checkedAtMs >= PROBE_TTL_MS
      if (!due) continue
      const probing = this.probe(instanceId, false)
      if (retry) this.probes.get(instanceId)!.firstRetried = true
      if (neverChecked || (retry && options.waitForRetry)) firstChecks.push(probing)
    }
    if (!firstChecks.length) return
    // Each phase of an ordinary check has its own deadline; a forced one (after Add or an install)
    // also checks the installed files, which has none. The wait ends at this deadline either way,
    // and a check still running reports as a snapshots event when it ends.
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, FIRST_CHECK_WAIT_MS)
      timer.unref?.()
    })
    try {
      await Promise.race([Promise.all(firstChecks), deadline])
    } finally {
      clearTimeout(timer)
    }
  }

  async llmProviders(scope: ProviderScope): Promise<LlmProviderOption[]> {
    await this.awaitFirstChecks(Object.keys(this.instanceMap.list()), { waitForRetry: true })
    return this.listedLlmProviders(scope)
  }

  listedLlmProviders(scope: ProviderScope): LlmProviderOption[] {
    const entries = this.instanceMap.list()
    const apis: LlmProviderOption[] = []
    const agents: LlmProviderOption[] = []
    for (const [instanceId, entry] of Object.entries(entries)) {
      if (!entry.enabled) continue
      const record = this.listedRecord(instanceId)
      // A locked entry runs bot turns only: no picker offers it for a thread.
      if (record?.config.profile === 'locked') continue
      // A runtime lists nothing while it cannot run (a model API without its credential).
      const option = record && this.named(record, record.runtime.llmProvider?.())
      if (!option) continue
      const visible = visibleProviderOption({ ...option, instanceId }, this.prefs.get(instanceId))
      // Each model says whether and how it names threads.
      const view = this.entryView(instanceId)
      const models = visible.models.map((model) => ({ ...model, title: this.titleListingOf(instanceId, model.id, view) }))
      const listed = { ...visible, models, instanceId }
      // In the order the pickers have always shown: model APIs (fixed-id entries) by name, then agents.
      ;(record.driver.instanceIdFor ? apis : agents).push(listed)
    }
    return [...apis.sort((a, b) => a.label.localeCompare(b.label)), ...agents]
  }

  /** The record of an instance the listings show, or undefined (unknown, or signed out in Mousse). */
  private listedRecord(instanceId: string): InstanceRecord | undefined {
    const record = this.recordOrUndefined(instanceId)
    // An instance signed out in Mousse lists nothing, whatever its runtime says.
    return record && !this.isSignedOut(record) ? record : undefined
  }

  /** An added instance is named after itself, so two Claude instances read apart. */
  private named<T extends { label: string }>(record: InstanceRecord, value: T | undefined): T | undefined {
    return value && !record.builtIn ? { ...value, label: this.displayName(record) } : value
  }

  private addOptions(): ProviderAddOption[] {
    const entries = this.instanceMap.list()
    const options: ProviderAddOption[] = []
    for (const driver of this.drivers.values()) {
      for (const option of driver.addOptions?.() ?? []) {
        let instanceId: string | undefined
        try {
          instanceId = driver.instanceIdFor?.(option.config)
        } catch {
          continue
        }
        // Only a fixed-id driver offers options: their id is known before they are added.
        if (instanceId === undefined) continue
        const { config, ...shown } = option
        options.push({ ...shown, add: { driver: driver.kind, config: { ...config } }, instanceId, added: Object.prototype.hasOwnProperty.call(entries, instanceId) })
      }
    }
    return options.sort((a, b) => a.label.localeCompare(b.label))
  }

  private async usage(scope: ProviderScope, options: { includeSignedOut?: boolean } = {}): Promise<ProviderUsage[]> {
    return Promise.all(this.usageIds(scope, !!options.includeSignedOut).map(({ instanceId, signedOut }) => this.readUsage(instanceId, signedOut)))
  }

  /** The instances with a usage reader that are on in `scope`: signed in, and with `includeSignedOut` the rest. */
  private usageIds(scope: ProviderScope, includeSignedOut: boolean): Array<{ instanceId: string; signedOut: boolean }> {
    const entries = this.instanceMap.list()
    return Object.keys(entries).flatMap((instanceId): Array<{ instanceId: string; signedOut: boolean }> => {
      const record = this.recordOrUndefined(instanceId)
      if (!record?.runtime.usage || record.stopped || !entries[instanceId]!.enabled) return []
      if (record.runtime.configured()) return [{ instanceId, signedOut: false }]
      return includeSignedOut ? [{ instanceId, signedOut: true }] : []
    })
  }

  /** One instance's usage, within `USAGE_READ_MS`; a signed-out one is listed for Reconnect and not asked. */
  private async readUsage(instanceId: string, signedOut: boolean): Promise<ProviderUsage> {
    {
      const record = this.record(instanceId, { allowDisabled: true })
      const named = { id: instanceId, label: this.displayName(record), ...(record.runtime.useLimitReset ? { resettable: true as const } : {}) }
      // Not signed in: listed for Reconnect, never asked (a runtime may need its sign-in to answer).
      if (signedOut) return { ...named, status: 'unavailable', windows: [], signedOut: true, message: 'Signed out' }
      const controller = new AbortController()
      // A runtime that ignores the signal still cannot hold the page up past the deadline.
      const late = new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(new Error('The usage did not arrive in time.')), { once: true }))
      const timer = setTimeout(() => controller.abort(), USAGE_READ_MS)
      try {
        return { ...named, ...(await Promise.race([record.runtime.usage!(controller.signal), late])) }
      } catch (error) {
        return { ...named, status: 'error', windows: [], message: controller.signal.aborted ? 'The usage did not arrive in time.' : errorText(error) }
      } finally {
        clearTimeout(timer)
      }
    }
  }

  /**
   * Takes a PATH reading: its entries, then the folders npm and the Node version managers install into
   * as the stored environment names them (Windows). Checks that found nothing run again.
   */
  private useShellPath(result: ShellPathResult): void {
    if (!result.entries.length) return
    this.searchPathAt = this.now()
    const folders = result.variables ? windowsCliFolders({ ...process.env, ...result.variables }) : []
    this.searchPath = [...new Set([...result.entries, ...folders])]
    for (const state of this.probes.values())
      if (state.result?.install === 'not_installed') state.checkedAtMs = undefined
  }

  /** Reads the PATH again (`recaptureShellPath`) unless the last reading is recent; one reading at a time. */
  private refreshSearchPath(): Promise<void> {
    // Only a gateway on the real PATH reading reads it again by default (a fixed one, as in tests, stays fixed).
    const recapture = this.options.recaptureShellPath ?? (!this.options.shellPath && process.platform === 'win32' ? () => captureShellPath() : undefined)
    if (!recapture || this.searchPathReading) return this.searchPathReading ?? Promise.resolve()
    if (this.now() - this.searchPathAt < SEARCH_PATH_REFRESH_MS) return Promise.resolve()
    // Counted from the start, so a reading that fails is not tried again on every check.
    this.searchPathAt = this.now()
    this.searchPathReading = recapture()
      .then((result) => this.useShellPath(result))
      .catch(() => {})
      .finally(() => { this.searchPathReading = undefined })
    return this.searchPathReading
  }

  /**
   * Single-flight probe of one instance; a timeout keeps the last good values (stale). `handshake`
   * (Add, Recheck, after install) also runs the runtime's start-up check, which records its facts.
   */
  private probe(instanceId: string, force: boolean, options: { handshake?: boolean; refreshModels?: boolean; quiet?: boolean } = {}): Promise<void> {
    const state = this.probeState(instanceId)
    if (options.refreshModels) state.refreshModelsAfterProbe = true
    if (state.probing) return state.probing
    // Its executable is being replaced: the check after the update reads the new one.
    if (this.beingReplaced(instanceId)) return Promise.resolve()
    // A kind Mousse no longer runs has nothing to check.
    const stored = this.instanceMap.get(instanceId)
    if (stored && this.drivers.get(stored.driver)?.replacedBy) return Promise.resolve()
    let upgraded = false
    let detectedSignIn = false
    let listedModels = false
    const run = async () => {
      await Promise.race([this.shellPath, new Promise((resolve) => setTimeout(resolve, SHELL_PATH_WAIT_MS).unref?.())])
      // A forced check (Recheck, after an install, before an update) reads the stored PATH again, so a CLI
      // installed, moved or removed since Mousse started is seen as it is now.
      if (force) await Promise.race([this.refreshSearchPath(), new Promise((resolve) => setTimeout(resolve, SHELL_PATH_WAIT_MS).unref?.())])
      if (this.stopped) return
      const record = this.record(instanceId, { allowDisabled: true })
      const override = record.config.binaryPath
      // Signed out in Mousse: reported as such without asking the runtime (no CLI status check).
      const signedOut = this.isSignedOut(record)
      const modelsBefore = record.runtime.modelsRefreshedAt?.()
      const listingInProgress = this.modelRefreshes.has(instanceId)
      let result = await probeInstance({
        driver: record.driver,
        runtime: record.runtime,
        ...(signedOut ? { auth: async () => this.signedOutReading(record) } : {}),
        env: { ...record.env, searchPath: [...this.searchPath, ...(record.env.driverSearchPath ?? [])] },
        ...(override ? { override } : {}),
        config: record.config,
        force,
        ...(options.handshake ? { handshake: true } : {}),
        ...(this.options.probeTimeouts ? { timeouts: this.options.probeTimeouts } : {})
      })
      // An executable without a version flag shows only through its start-up check: a periodic check
      // keeps what the last one found until the program or its settings change.
      const revision = this.counters.get(instanceId).configRevision
      if (result.handshakeRan) state.handshake = { runs: result.runs, ...(result.fingerprint ? { fingerprint: result.fingerprint } : {}), revision }
      else if (state.handshake && record.driver.versionArgs?.(record.config) === null && result.runs.state === 'yes' &&
          state.handshake.revision === revision && sameBinary(state.handshake.fingerprint, result.fingerprint))
        result = { ...result, runs: state.handshake.runs }
      const before = state.lastGood
      state.result = result
      state.checkedAtMs = this.now()
      if (!result.timedOut) {
        state.lastGood = result
        this.noteVersion(result.binary)
      }
      // A different account than the last check: sessions made on the old one are not resumed.
      this.noteAuth(record, result.auth)
      if (options.handshake) this.captureFacts(record)
      // A different program than the last check saw (a CLI upgrade): its models come right away.
      upgraded = !result.timedOut && Boolean(before?.fingerprint && result.fingerprint && !sameBinary(before.fingerprint, result.fingerprint))
      // A terminal sign-in is visible only once a check reads it. Checks after a Mousse sign-in
      // pass their own decision. Pi handles its external credential changes on its catalog cycle.
      detectedSignIn = options.refreshModels === undefined && record.driver.kind !== 'pi' &&
        !result.timedOut && result.auth.state === 'signed_in' && (before?.auth.state === 'signed_out' || before?.auth.state === 'expired')
      const modelsAfter = record.runtime.modelsRefreshedAt?.()
      listedModels = !listingInProgress && modelsAfter !== undefined && modelsAfter !== modelsBefore
    }
    state.probing = run()
      .catch((error) => {
        console.warn('[harness] provider check failed', { instanceId, error: errorText(error) })
        state.checkedAtMs = this.now()
        // Recorded like a check that did not finish: the last good values stay (stale), or the
        // page says what failed and offers Check again, never "Checking" until the TTL ends.
        const message = `The check failed: ${errorText(error)}`
        const last = state.lastGood
        state.result = {
          checkedAt: new Date(this.now()).toISOString(),
          install: last?.install ?? 'unknown',
          runs: { state: 'unknown', message },
          auth: { state: 'unknown', message },
          timedOut: Boolean(last)
        }
      })
      .finally(() => {
        state.probing = undefined
        // A version the runtime has not seen may start background work of its own (`DriverRuntime.probed`); a check for
        // Mousse's own model listings (the startup and scheduled passes) does not.
        if (!this.stopped && !options.quiet && state.lastGood && state.result === state.lastGood) {
          try {
            this.recordOrUndefined(instanceId)?.runtime.probed?.(state.lastGood.binary?.version, { ...(state.lastGood.fingerprint ? { fingerprint: state.lastGood.fingerprint } : {}), soon: force })
          } catch (error) {
            console.warn('[harness] after-check work failed', { instanceId, error: errorText(error) })
          }
        }
        const refreshModels = state.refreshModelsAfterProbe || detectedSignIn
        delete state.refreshModelsAfterProbe
        if (!this.stopped) this.changed(instanceId)
        // A handshake can already list the models. Otherwise queue discovery once the check ends.
        if (refreshModels && !listedModels) this.refreshAfterSetup(instanceId)
        else if (upgraded) this.refreshAfterUpgrade(instanceId)
      })
    return state.probing
  }

  private toolControlReasonView(driver: HarnessDriver, config: InstanceConfig, version: string | undefined, instanceId: string): { toolControlReason?: string } {
    const reason = driver.toolControlReason?.(config, version, instanceId)
    return reason ? { toolControlReason: reason } : {}
  }

  private snapshot(instanceId: string, scope: ProviderScope): InstanceSnapshot {
    const record = this.record(instanceId, { allowDisabled: true })
    const { driver, config, runtime } = record
    const state = this.probes.get(instanceId)
    const latest = state?.result
    const stale = Boolean(latest?.timedOut)
    const shown = stale ? state?.lastGood : latest
    const operation = [...this.operations.values()].find((entry) => entry.started.instanceId === instanceId && entry.started.kind !== 'sign_in')
    const installing = Boolean(operation) || runtime.installState?.().installing === true
    const installProgress = operation?.progress ?? (runtime.installState?.().progress ? { message: runtime.installState!().progress! } : undefined)
    const managed = runtime.managed?.()
    // Signed out in Mousse wins over a check that started before the sign-out.
    const auth = this.isSignedOut(record) ? this.signedOutReading(record) : shown?.auth ?? { state: 'unknown' as const }
    const update = this.updateFor(record)
    const rollback = this.rollbackFor(record)
    const settingsNotice = this.settingsNotices.get(instanceId)
    const settingsFile = this.settingsFileView(record)
    const sameAccount = auth.state === 'signed_in' ? this.sameAccountNote(record) : undefined
    const dropped = this.droppedEnvNote(record)
    const prefs = this.prefs.get(instanceId)
    const listed = runtime.models()
    const models = state?.models
    // The runtime keeps the age of the list it stores; a runtime without that knows this run's refreshes.
    const refreshedAt = runtime.modelsRefreshedAt ? runtime.modelsRefreshedAt() : models?.refreshedAt
    // Recomputed on every snapshot: the user may edit their Claude settings at any time.
    const limits = this.permissionLimitsOf(record)
    const cacheHour = this.promptCacheHourOf(record)
    const signInStep: NextStep | undefined = auth.state === 'signed_out' || auth.state === 'expired'
      ? { action: 'sign_in', label: auth.state === 'expired' ? 'Sign in again' : 'Sign in', ...(auth.signInCommand ? { command: auth.signInCommand } : {}) }
      : undefined
    // A retired entry runs nothing and keeps asking to move (it offers no sign-in) until it moved.
    const retired = retiredPrompt(driver, instanceId, record.config)
    // A kind Mousse no longer runs offers nothing to do: it stays off, and a chat on it picks another provider.
    const replaced = driver.replacedBy
    const nextStep: NextStep | undefined = retired ? { action: 'move', label: 'Move', title: retired.title, detail: retired.detail } : replaced ? undefined : signInStep
    // A retired or replaced entry offers no model to choose, custom ones included (its prefs are kept).
    const entries = retired || replaced ? [] : modelsWithPrefs(listed, prefs)
    this.names.remember(instanceId, entries)
    const names = this.unlistedNames(instanceId, entries)
    return {
      instanceId,
      driver: driver.kind,
      displayName: this.displayName(record),
      builtIn: record.builtIn,
      scope,
      enabled: instanceEnabled(record.entry.enabled),
      install: {
        state: installing ? 'installing' : shown?.install ?? 'unknown',
        ...(operation ? { operationId: operation.started.operationId } : {}),
        ...(installing && installProgress ? { progress: installProgress } : {}),
        canInstall: driver.canInstall && Boolean(runtime.install),
        ...(managed?.bytes !== undefined && runtime.removeInstall ? { downloaded: { bytes: managed.bytes } } : {}),
        ...(managed?.checksum ? { checksum: managed.checksum } : {}),
        ...(managed?.advisory ? { advisory: managed.advisory } : {})
      },
      runs: retired
        ? { state: 'no', message: `${retired.title}. ${retired.detail}` }
        : replaced
          ? { state: 'no', failure: 'replaced', message: `${driver.replacedBy} replaced it. Choose ${driver.replacedBy} or another model to keep chatting. Your chats stay.` }
          : shown?.runs ?? { state: 'unknown' },
      auth: {
        state: auth.state,
        // Keyed by its salted hash: the vendor's account id never leaves the gateway.
        ...(auth.account?.label ? { account: { id: auth.subject ? this.counters.accountIdentity(record.env.homeId, auth.subject) : 'unknown', label: auth.account.label } } : {}),
        ...(auth.methodLabel ?? methodLabelOf(driver, record.config) ? { methodLabel: auth.methodLabel ?? methodLabelOf(driver, record.config) } : {}),
        ...(sameAccount || dropped || auth.message ? { message: [auth.message, sameAccount, dropped].filter(Boolean).join(' ') } : {}),
        canSignOut: Boolean(runtime.signOut) && (auth.state === 'signed_in' || auth.state === 'expired') && (this.ownsSignIn(record) || auth.ownedByMousse === true),
        ...(runtime.signIn && auth.canSignIn ? { canSignIn: true } : {}),
        ...(runtime.adoptApiKey ? { canTakeKey: true } : {}),
        ...(auth.credential ? { credential: auth.credential } : {})
      },
      // For apps from before Mousse stopped checking agent versions, whose status line reads it.
      compatibility: { state: 'tested' },
      ...(update ? { update } : {}),
      ...(rollback ? { rollback } : {}),
      ...(shown?.binary ? { binary: shown.binary } : {}),
      caps: driver.caps(config, shown?.binary?.version, this.currentFacts(instanceId), instanceId),
      incognito: driver.incognito === true,
      ...this.toolControlReasonView(driver, config, shown?.binary?.version, instanceId),
      ...(limits ? { permissionLimits: limits } : {}),
      ...(cacheHour ? { promptCacheHour: cacheHour } : {}),
      config: this.configView(record),
      ...this.registryIconOf(record),
      models: {
        entries,
        ...(names ? { names } : {}),
        source: listed.length ? (models?.live || (runtime.modelsRefreshedAt && refreshedAt) ? 'live' : 'cached') : prefs.custom.length ? 'manifest' : 'none',
        canAddCustom: driver.customModels && !retired && !replaced,
        ...(refreshedAt ? { refreshedAt } : {}),
        ...(models?.error ? { error: models.error } : {})
      },
      ...(latest ? { checkedAt: latest.checkedAt } : {}),
      stale,
      ...(state?.lastGood ? { lastGoodAt: state.lastGood.checkedAt } : {}),
      ...(nextStep ? { nextStep } : {}),
      ...(settingsNotice ? { settingsNotice } : {}),
      ...(settingsFile ? { settingsFile } : {}),
      ...(runtime.modelRoute ? { canRouteModels: true as const } : {}),
      telemetry: runtime.supportsTelemetry?.() === false ? { setting: 'none' } : telemetryView(driver, config, record.env.home)
    }
  }

  /**
   * What a built-in vendor service adds last to the processes it starts: the entry's telemetry
   * switch, from its newest revision.
   */
  enforcedFor(instanceId: string): { env?: Readonly<Record<string, string>>; args?: readonly string[] } {
    const env = this.recordOrUndefined(instanceId)?.env
    return { ...(env?.enforced ? { env: env.enforced } : {}), ...(env?.enforcedArgs ? { args: env.enforcedArgs } : {}) }
  }

  /**
   * Variables stored on an instance with its own home that its processes no longer get (they say
   * where the sign-in lives or pick a credential), so the editor's list does not mislead.
   */
  private droppedEnvNote(record: InstanceRecord): string | undefined {
    if (!record.env.home) return undefined
    const names = Object.keys(record.config.env ?? {}).filter((name) => reservedEnvName(record.driver.kind, name))
    const keys = reservedLaunchKeys(record.driver.kind, record.config.args)
    const parts = [
      ...(names.length ? [`Not used: ${names.join(', ')}. This entry signs in to its own account, so Mousse does not pass these variables to it; remove them, or add an entry on your own setup to run with a key.`] : []),
      ...(keys.length ? [`Not used: the launch arguments that set ${keys.join(', ')}. They would move this account's sign-in or state, or send it somewhere else; remove them.`] : [])
    ]
    return parts.length ? parts.join(' ') : undefined
  }

  /**
   * "Same account as <name>." when another enabled instance of the driver is signed in to the same
   * account (a second sign-in that picked the account the first one has). Undefined otherwise.
   */
  private sameAccountNote(record: InstanceRecord): string | undefined {
    const mine = this.probes.get(record.instanceId)?.fingerprint
    if (!mine) return undefined
    const names: string[] = []
    for (const [otherId, entry] of Object.entries(this.instanceMap.list())) {
      if (otherId === record.instanceId || entry.driver !== record.driver.kind || !entry.enabled) continue
      const other = this.records.get(otherId)
      if (other && this.probes.get(otherId)?.fingerprint === mine) names.push(this.displayName(other))
    }
    return names.length ? `Same account as ${names.join(' and ')}.` : undefined
  }

  /**
   * The update on offer for an instance: from the last good check and the newest version known
   * now, so a version learned later shows without another probe.
   */
  private updateFor(record: InstanceRecord): UpdateAffordance | undefined {
    const good = this.probes.get(record.instanceId)?.lastGood
    if (!good) return undefined
    const latest = record.runtime.pinned
      ? record.runtime.pinned().version
      // Mousse's own copy updates to what its install source publishes, not the package's newest.
      : good.binary?.owner === 'managed' && record.runtime.managedLatestVersion
        ? record.runtime.managedLatestVersion()
        : this.latest.get(latestSourceFor(record.driver, good.binary))
    return updateAffordance(record.driver, good.binary, latest)
  }

  /** A turn on the entry ended normally: the version its last check found worked on that executable. */
  private recordWorked(instanceId: string): void {
    const binary = this.probes.get(instanceId)?.lastGood?.binary
    if (!binary?.path || !binary.version) return
    const before = this.worked.get(binary.path)
    this.worked.record(binary.path, binary.version)
    // The offer of every entry on this executable goes away (or changes) with it.
    if (before !== undefined && before !== binary.version) for (const other of this.recordsRunning(binary.path)) this.changed(other.instanceId)
  }

  /**
   * Roll back: Mousse's own install offers the version it kept; the user's own copy the last version that worked
   * there, else the one its last update replaced. Only an earlier version than the installed one.
   */
  private rollbackFor(record: InstanceRecord): RollbackOffer | undefined {
    const binary = this.probes.get(record.instanceId)?.lastGood?.binary
    // A runtime that ships with Mousse changes only with Mousse.
    if (binary?.source === 'bundled') return undefined
    if (binary?.owner === 'managed') return rollbackOffer(record.driver, binary, { kept: record.runtime.keptInstall?.()?.version })
    const path = binary?.path
    return rollbackOffer(record.driver, binary, path ? { worked: this.worked.get(path), replaced: this.worked.replaced(path) } : {})
  }

  /**
   * A check read the version of the user's own copy: another version than the last check there is an update (Update,
   * npm or WinGet in a terminal, the CLI's own updater, another computer's Settings), and the one it replaced is kept
   * for Roll back. Mousse's own installs keep theirs on disk instead.
   */
  private noteVersion(binary: InstanceBinary | undefined): void {
    if (!binary?.path || !binary.version || binary.owner === 'managed' || binary.source === 'bundled') return
    if (this.worked.seen(binary.path, binary.version)) for (const other of this.recordsRunning(binary.path)) this.changed(other.instanceId)
  }

  /**
   * Looks up the newest published version of the CLIs the enabled instances run. Never awaited, never
   * on a probe or a turn; a lookup that learns something new publishes the snapshots again.
   */
  private refreshLatest(instanceIds: readonly string[]): void {
    if (this.stopped) return
    const entries = this.instanceMap.list()
    // Instances of one driver share a package: one lookup, one publish.
    const packages = new Set<string>()
    for (const instanceId of instanceIds) {
      const entry = entries[instanceId]
      const driver = entry?.enabled ? this.drivers.get(entry.driver) : undefined
      const binary = this.probes.get(instanceId)?.lastGood?.binary
      const record = driver ? this.recordOrUndefined(instanceId) : undefined
      const runtime = record?.runtime
      // Before the first check, Mousse's own install runs when there is one and no executable is set.
      const runsManaged = binary ? binary.owner === 'managed' : Boolean(runtime?.managed?.()) && !record?.config.binaryPath
      if (driver && runsManaged && runtime?.managedLatestVersion) {
        // A managed copy's newest version is its install source's, never the package registry's.
        const key = `managed:${driver.kind}`
        if (!runtime.refreshManagedLatest || packages.has(key)) continue
        packages.add(key)
        void runtime.refreshManagedLatest().then((changed) => {
          if (changed && !this.stopped) this.changed(instanceId)
        }, () => undefined)
        continue
      }
      const source = driver ? latestSourceFor(driver, binary) : undefined
      const key = source?.kind === 'npm' ? source.package : source?.kind === 'brew' ? `brew:${source.name}` : undefined
      if (!source || !key || packages.has(key)) continue
      packages.add(key)
      void this.latest.refresh(source).then((changed) => {
        if (changed && !this.stopped) this.changed(instanceId)
      })
    }
  }

  /** Each driver's own migration of its stored instances (`HarnessDriver.upgrade`), once at start. */
  private upgradeDrivers(): void {
    let entries: Array<[string, { driver: string; config?: Record<string, unknown> }]> = []
    try {
      entries = Object.entries(this.instanceMap.list()) as typeof entries
    } catch (error) {
      console.warn('[harness] could not read the instances to upgrade', errorText(error))
      return
    }
    for (const driver of this.drivers.values()) {
      if (!driver.upgrade) continue
      try {
        driver.upgrade({
          profileHome: this.options.profileHome,
          instances: entries.filter(([, entry]) => entry.driver === driver.kind).map(([instanceId, entry]) => ({ instanceId, config: entry.config }))
        })
      } catch (error) {
        console.warn('[harness] driver upgrade failed', { driver: driver.kind, error: errorText(error) })
      }
    }
  }

  /**
   * The CLI's own settings file an entry reads (`HarnessDriver.settingsFile`), found from the
   * environment its processes start with (its own home, else the user's). Shared when the entry runs
   * in the user's own home, where the terminal's CLI reads the same file.
   */
  private vendorSettingsTarget(record: InstanceRecord): VendorSettingsTarget | undefined {
    const file = record.driver.settingsFile
    if (!file) return undefined
    const path = file.path(launchEnvOf(record.entry.driver, record.env, record.config), record.config)
    return path ? { path, shared: !record.env.home, file } : undefined
  }

  private readVendorSettings(target: VendorSettingsTarget): VendorSettingsView {
    return target.file.read(target.path, { shared: target.shared })
  }

  private settingsFileView(record: InstanceRecord): InstanceSnapshot['settingsFile'] {
    const target = this.vendorSettingsTarget(record)
    if (!target) return undefined
    let revision: number | undefined
    try {
      revision = statSync(target.path).mtimeMs
    } catch {
      revision = undefined
    }
    return { path: target.path, shared: target.shared, ...(revision !== undefined ? { revision } : {}) }
  }

  private async setModelRoute(input: SetModelRouteInput): Promise<ModelRouteView> {
    const record = this.record(input.instanceId, { allowDisabled: true })
    const view = record.runtime.modelRoute?.()
    if (!view) return harnessFail('unsupported', `${this.displayName(record)} has no model provider to choose.`, input.instanceId)
    let route: CodexModelRoute | undefined
    if (input.route) {
      // Only what the file offers now, exactly as shown: a changed address is agreed to again.
      const offer = view.offer
      if (!offer || offer.table !== input.route.table || offer.baseUrl !== input.route.baseUrl)
        return harnessFail('unsupported', "Codex's config.toml changed since it was shown. Check it again.", input.instanceId)
      route = { kind: 'custom', table: offer.table, baseUrl: offer.baseUrl }
    }
    const next = await this.storeModelRoute(record, route)
    return next.runtime.modelRoute?.() ?? view
  }

  /** Stores (or with undefined clears) an entry's model route and starts it over on it. */
  private async storeModelRoute(record: InstanceRecord, route: CodexModelRoute | undefined): Promise<InstanceRecord> {
    const instanceId = record.instanceId
    const config = this.storedConfig(record)
    if (route) config.modelRoute = route
    else delete config.modelRoute
    this.storeConfig(record, config)
    // Another account: threads, limits and the sign-in check start over on the new route.
    this.counters.bumpConfig(instanceId)
    this.counters.bumpAccount(instanceId)
    const next = this.record(instanceId, { allowDisabled: true })
    await next.runtime.modelRouteChanged?.()
    void this.probe(instanceId, true)
    this.changed(instanceId)
    return next
  }

  private async setVendorSetting(input: SetVendorSettingInput): Promise<VendorSettingsView> {
    const record = this.record(input.instanceId, { allowDisabled: true })
    const target = this.vendorSettingsTarget(record)
    if (!target) return harnessFail('unsupported', 'Mousse does not edit the settings of this provider.', input.instanceId)
    // The user's own file is also their terminal's: an edit changes the CLI there too. Only a window
    // or the CLI on this computer reaches this method (see the handler).
    // The value is never logged or echoed: a failure names the setting, not what was typed. Mousse's
    // own refusals reach the window as they are ("File changed, reload."); a file system failure
    // only by its code.
    try {
      target.file.write(target.path, input.key, input.value, input.expectedRevision)
    } catch (error) {
      if (error instanceof SettingsFileError) return harnessFail('unsupported', error.message, input.instanceId)
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      return harnessFail('unsupported', `Mousse couldn't write ${basename(target.path)}${typeof code === 'string' ? ` (${code})` : ''}.`, input.instanceId)
    }
    // Every entry reading the same file runs differently now (another key, URL or model). Removing
    // the provider or its key in Mousse also ends the route an entry agreed to on it: it goes back to
    // ChatGPT instead of stopping on a key that is gone.
    const endsRoute = target.file.endsRoute?.(input.key, input.value) === true
    const entries = this.instanceMap.list()
    for (const instanceId of Object.keys(entries)) {
      const other = this.recordOrUndefined(instanceId)
      if (!other || this.vendorSettingsTarget(other)?.path !== target.path) continue
      if (endsRoute && other.config.modelRoute) {
        try {
          await this.storeModelRoute(other, undefined)
        } catch (error) {
          console.warn('[harness] could not end the model route', { instanceId, error: errorText(error) })
        }
      } else void this.probe(instanceId, true).catch(() => undefined)
    }
    this.emitSnapshots({ kind: 'device' })
    return this.readVendorSettings(target)
  }

  /**
   * Whether Mousse owns the instance's sign-in: a private home, a Mousse-managed agent, or a pi
   * provider key Mousse stores, or a driver whose sign-in is always Mousse's (Antigravity's Google
   * session, whichever executable runs). The built-in CLIs use the user's own terminal login.
   */
  private ownsSignIn(record: InstanceRecord): boolean {
    if (record.entry.driver === 'pi' || record.driver.ownsSignIn) return true
    // One sign-in per computer: Mousse's own copy uses the user's sign-in too.
    if (record.driver.sharedSignIn) return false
    if (record.env.home) return true
    return Boolean(record.runtime.managed?.()) && !record.config.binaryPath
  }

  /** The settings the editor shows, all from the instance config. */
  private configView(record: InstanceRecord): InstanceConfigView {
    const source = record.config
    return {
      ...(record.config.displayName ? { displayName: currentDefaultName(record.entry.driver, record.config.displayName) } : {}),
      home: record.env.home ? 'private' : 'default',
      ...(record.env.home ? { homePath: record.env.home } : {}),
      ...(source.binaryPath ? { binaryPath: source.binaryPath } : {}),
      args: [...(source.args ?? [])],
      env: { ...(source.env ?? {}) },
      ...(record.config.loginMethod ? { loginMethod: record.config.loginMethod } : {}),
      ...(record.config.movedTo ? { movedTo: record.config.movedTo } : {}),
      ...(record.config.setup ? { setup: record.config.setup } : {}),
      ...(record.config.profile ? { profile: record.config.profile } : {}),
      ...(record.config.source?.kind === 'registry'
        ? { source: { kind: 'registry' as const, agentId: record.config.source.agentId, version: record.config.source.version, distribution: record.config.source.distribution } }
        : {})
    }
  }

  /**
   * A registry agent's cached icon. When there is none yet (just added, or added before Mousse
   * cached icons), it is fetched once in the background and the snapshots go out again once it is
   * stored; a failed or refused icon is not fetched again from here (`AcpRegistry.cacheIcon`).
   */
  private registryIconOf(record: InstanceRecord): { iconDataUrl?: string; iconMonochrome?: boolean } {
    const source = record.config.source
    const registry = this.options.registry
    if (source?.kind !== 'registry' || !registry?.icon) return {}
    const icon = registry.icon(source.agentId)
    if (icon) return icon
    const agentId = source.agentId
    if (registry.cacheIcon && !this.iconRequests.has(agentId)) {
      this.iconRequests.add(agentId)
      void registry.cacheIcon(agentId)
        .then((stored) => {
          if (stored) this.emitSnapshots({ kind: 'device' })
        }, () => undefined)
        .finally(() => this.iconRequests.delete(agentId))
    }
    return {}
  }

  /** The name an entry shows (`displayName`), read from its stored config without building its runtime. */
  private storedName(instanceId: string, entry: ProviderInstanceConfig): string {
    const name = entry.config?.displayName
    if (typeof name === 'string' && name.trim()) return currentDefaultName(entry.driver, name.trim())
    const driver = this.drivers.get(entry.driver)
    if (!driver || entry.driver === 'pi') return instanceId
    if (isBuiltInInstance(instanceId, entry.driver)) return driver.label
    return `${driver.label} (${instanceId.slice(instanceId.indexOf(':') + 1)})`
  }

  private displayName(record: InstanceRecord): string {
    if (record.config.displayName) return currentDefaultName(record.entry.driver, record.config.displayName)
    if (record.entry.driver === 'pi') {
      const providerId = piProviderIdOf(record.instanceId) ?? record.instanceId
      return this.options.piDisplayName?.(providerId) ?? providerId
    }
    if (record.builtIn) return record.driver.label
    return `${record.driver.label} (${record.instanceId.slice(record.instanceId.indexOf(':') + 1)})`
  }

  // -- Mutations --------------------------------------------------------------------------------

  /**
   * Where `add` would put a new entry of `driver` (one without a fixed id): its id and the config it would store.
   * Throws what `add` would refuse with. `add` and the Add dialog's preview (`addPreview`) both use it, so the
   * settings file the dialog names is the one the entry will read.
   */
  private planAdd(
    driver: HarnessDriver,
    patch: InstanceConfigPatch,
    slug: string | undefined,
    internal: Pick<InstanceConfig, 'profile'> = {}
  ): { instanceId: string; config: Record<string, unknown> } {
    if (patch.provider !== undefined) return harnessFail('unsupported', `${driver.label} takes no model provider.`)
    const entries = this.instanceMap.list()
    const hasOne = Object.values(entries).some((entry) => entry.driver === driver.kind)
    if (hasOne && !driver.multiInstance) return harnessFail('unsupported', `${driver.label} supports one instance in this version.`)
    // The first instance of an agent runs on the user's own setup (their CLI and its sign-in), under
    // the driver's usual id; further ones are other accounts with private homes.
    const ownSetup = defaultInstanceId(driver.kind)
    // An entry that must have a home of its own (a managed Codex) is never the user's own setup,
    // and does not count as one.
    const rule = privateHomeRule(driver, driver.decodeConfig({ ...(patch as Record<string, unknown>), ...(internal.profile ? { home: 'private', profile: internal.profile } : {}) }))
    const hasOwnSetup = Object.values(entries).some((entry) => entry.driver === driver.kind && privateHomeRule(driver, driver.decodeConfig(entry.config)) !== 'required')
    // A driver whose home depends on the setup has one entry on the user's own setup at most.
    if (driver.privateHomeFor && rule === 'forbidden' && hasOwnSetup)
      return harnessFail('unsupported', `${driver.label} on your own setup is already added. Add one Mousse manages for another account.`)
    const useOwnSetup = rule !== 'required' && ownSetup !== undefined && !hasOwnSetup && !Object.prototype.hasOwnProperty.call(entries, ownSetup)
    let instanceId = useOwnSetup ? ownSetup : ''
    let named = patch
    if (!useOwnSetup) {
      // A further entry the caller did not name is "<Label> 2", "<Label> 3", ... (the first name no entry has).
      if (!patch.displayName?.trim()) {
        const names = Object.entries(entries).map(([id, entry]) => this.storedName(id, entry))
        named = { ...patch, displayName: nextEntryName(driver.label, names) }
      }
      // An id whose state directory is still on disk (a removal that could not delete it) is taken.
      const taken = new Set(Object.keys(entries))
      instanceId = addedInstanceId(driver.kind, named.displayName ?? undefined, taken, slug)
      while (existsSync(instanceStateDir(this.options.profileHome, instanceId))) {
        taken.add(instanceId)
        instanceId = addedInstanceId(driver.kind, named.displayName ?? undefined, taken, slug)
      }
    }
    const config = useOwnSetup
      ? this.applyConfigPatch({}, {
          ...(patch.displayName ? { displayName: patch.displayName } : {}),
          ...(patch.setup ? { setup: patch.setup } : {}),
          ...(patch.binaryPath ? { binaryPath: patch.binaryPath } : {}),
          ...(patch.args?.length ? { args: patch.args } : {}),
          ...(patch.env && Object.keys(patch.env).length ? { env: patch.env } : {})
        }, driver)
      : this.applyConfigPatch({ home: driver.privateHome && rule !== 'forbidden' ? 'private' : 'default' }, named, driver)
    if (internal.profile && !useOwnSetup && config.home === 'private') config.profile = internal.profile
    return { instanceId, config }
  }

  /**
   * The settings file a new entry of `input.driver` would read (`HarnessDriver.settingsFile`), before it is added:
   * found as `add` would place it and as `vendorSettingsTarget` reads it. Nothing is written or started. Undefined
   * for a driver without one, or one whose entries have fixed ids.
   */
  private addPreview(input: Pick<AddInstanceInput, 'driver' | 'config'>): AddPreview {
    const driver = this.drivers.get(input.driver)
    if (!driver) return harnessFail('unsupported', `Mousse cannot add a ${input.driver} instance.`)
    if (!driver.settingsFile || driver.instanceIdFor) return {}
    const { instanceId, config: stored } = this.planAdd(driver, input.config ?? {}, undefined)
    const planned = this.settingsFileOf(driver, instanceId, stored)
    if (!planned) return {}
    // An entry that already reads the same file is that setup, already added.
    const added = Object.entries(this.instanceMap.list()).find(
      ([id, entry]) => entry.driver === driver.kind && this.settingsFileOf(driver, id, entry.config ?? {})?.path === planned.path
    )
    return { settingsFile: planned, ...(added ? { addedAs: { instanceId: added[0], displayName: this.storedName(added[0], added[1]) } } : {}) }
  }

  /** The settings file an entry of `driver` with `stored` config reads (as `vendorSettingsTarget` finds it), and whether the user's CLI reads it too. */
  private settingsFileOf(driver: HarnessDriver, instanceId: string, stored: Record<string, unknown>): { path: string; shared: boolean } | undefined {
    if (!driver.settingsFile) return undefined
    const config = driver.decodeConfig(stored, instanceId)
    const home = this.homeFor(driver, config, instanceId)
    const env = instanceEnv({ instanceId, driver: driver.kind, configRevision: 0, ...(home ? { home } : {}), searchPath: this.searchPath })
    const path = driver.settingsFile.path(launchEnvOf(driver.kind, env, config), config)
    return path ? { path, shared: !home } : undefined
  }

  /** The private home an entry runs in, or undefined for the user's own. */
  private homeFor(driver: HarnessDriver, config: InstanceConfig, instanceId: string): string | undefined {
    const builtIn = isBuiltInInstance(instanceId, driver.kind)
    return alwaysPrivate(driver, config) || (config.home === 'private' && !builtIn) ? join(instanceStateDir(this.options.profileHome, instanceId), 'home') : undefined
  }

  /**
   * Adds an entry; an explicit add, so a removed (tombstoned) id comes back with a fresh entry. A
   * driver with fixed ids (`instanceIdFor`) returns an existing entry unchanged (`existed`).
   * `internal.profile` is the entry's profile, which only Mousse sets (the bot runner); no client passes one.
   */
  private async add(input: AddInstanceInput, internal: Pick<InstanceConfig, 'profile'> = {}): Promise<{ snapshot: InstanceSnapshot; existed: boolean }> {
    const driver = this.drivers.get(input.driver)
    if (!driver) return harnessFail('unsupported', `Mousse cannot add a ${input.driver} instance.`)
    if (driver.replacedBy) return harnessFail('unsupported', `${driver.label} no longer runs in Mousse. Add ${driver.replacedBy} instead.`)
    const patch = input.config ?? {}
    if (input.signIn === 'ambient') {
      // Cloud credentials are checked before anything is written: a failed check adds no entry.
      if (!driver.instanceIdFor || !driver.verifyAmbient) return harnessFail('unsupported', `${driver.label} has no cloud credentials to check.`)
      const instanceId = driver.instanceIdFor(patch)
      await this.removing.get(instanceId)
      // Read before the check: the credential it saves seeds the entry on the next read.
      const existed = Object.prototype.hasOwnProperty.call(this.instanceMap.list(), instanceId)
      const verified = await driver.verifyAmbient(patch)
      if (!verified.success) return harnessFail('signed_out', verified.error || 'Could not verify the credentials.', instanceId)
      await this.addFixed(driver, patch, false)
      await this.credentialsChanged(instanceId, { refreshModels: true })
      return { snapshot: this.snapshot(instanceId, { kind: 'device' }), existed }
    }
    if (driver.instanceIdFor) return this.addFixed(driver, patch)
    const { instanceId, config } = this.planAdd(driver, patch, input.slug, internal)
    await this.removing.get(instanceId)
    const entry: ProviderInstanceConfig = { driver: driver.kind, enabled: true, config }
    // An instance with a vendor mirror starts signed in, takes the launch settings its vendor file
    // still holds (a re-added built-in keeps them, as the seed does) unless the add set them, and
    // records the vendor tuple it found in the same write (the marker). When the file cannot be read
    // now, no marker is written, and the first start that reads it copies the same values.
    const record = driver.mirrorsVendorFile ? this.build(instanceId, entry) : undefined
    const mirror = record?.runtime.vendorMirror
    const vendor = mirror?.read()
    if (mirror) {
      if (vendor && vendor !== 'unreadable') {
        const copied = tupleConfig(vendor, mirror.fields)
        for (const field of unsetFields(config, mirror.fields)) if (field !== 'signedOut') config[field] = copied[field]
        config[MIRROR_MARKER_KEY] = mirrorHash(vendor)
      }
      config.signedOutInMousse = false
    }
    try {
      this.instanceMap.setEntry(instanceId, entry, { revive: true })
    } catch (error) {
      if (record) {
        this.records.delete(instanceId)
        void this.stopRuntime(record)
      }
      throw error
    }
    if (record) this.noteStored(record, config)
    // A removal of this id still waiting to delete its state folder (the own-setup ids are fixed:
    // `claude`, `codex`, ...) is called off: the new entry uses that folder.
    this.removals.delete(instanceId)
    // The vendor file holds other values than the new entry's (its sign-out, or launch settings the add set): mirror them.
    if (record && mirror && vendor && vendor !== 'unreadable' && mirrorHash(instanceTuple(config, mirror.fields)) !== mirrorHash(vendor)) {
      const failure = this.mirrorWrite(record, config)
      if (failure) console.warn('[harness] could not mirror a new instance to its settings file', { instanceId, error: errorText(failure) })
    }
    mkdirSync(instanceStateDir(this.options.profileHome, instanceId), { recursive: true, mode: 0o700 })
    this.changed(instanceId)
    void this.probe(instanceId, true, { handshake: true, refreshModels: true })
    return { snapshot: this.snapshot(instanceId, { kind: 'device' }), existed: false }
  }

  /**
   * An entry whose id its add input fixes (`pi:<provider>`): an existing one is returned as it is
   * (a CLI add runs twice safely); otherwise a fresh entry is written over any stale one an older
   * build left for a removed id, and the tombstone goes in the same write. The provider is not
   * stored: the id carries it.
   */
  private async addFixed(driver: HarnessDriver, patch: InstanceConfigPatch, refreshModels = true): Promise<{ snapshot: InstanceSnapshot; existed: boolean }> {
    const instanceId = driver.instanceIdFor!(patch)
    // A removal of this id still deleting its key ends first (`removing`).
    await this.removing.get(instanceId)
    if (Object.prototype.hasOwnProperty.call(this.instanceMap.list(), instanceId))
      return { snapshot: this.snapshot(instanceId, { kind: 'device' }), existed: true }
    const config: Record<string, unknown> = {}
    if (patch.displayName?.trim()) config.displayName = patch.displayName.trim()
    this.instanceMap.setEntry(instanceId, { driver: driver.kind, enabled: true, ...(Object.keys(config).length ? { config } : {}) }, { revive: true })
    // A runtime still held from before the removal is not reused, and the removal's pending
    // deletion of the state directory (the same fixed path) is called off: the new entry uses it.
    this.removals.delete(instanceId)
    const stale = this.records.get(instanceId)
    if (stale) {
      this.records.delete(instanceId)
      this.retire(stale)
    }
    mkdirSync(instanceStateDir(this.options.profileHome, instanceId), { recursive: true, mode: 0o700 })
    this.changed(instanceId)
    void this.probe(instanceId, true, { handshake: true, refreshModels })
    return { snapshot: this.snapshot(instanceId, { kind: 'device' }), existed: false }
  }

  /**
   * Saves an entry's secret through its runtime, then checks it again (after any check already
   * running, which read the old one). The value goes nowhere else: no log, event or error.
   */
  private async setSecret(instanceId: string, value: string): Promise<InstanceSnapshot> {
    const record = this.record(instanceId, { allowDisabled: true })
    this.refuseRetired(record)
    if (!record.runtime.setSecret) return harnessFail('unsupported', `${this.displayName(record)} takes no API key.`, instanceId)
    await record.runtime.setSecret(value)
    await this.credentialsChanged(instanceId)
    this.emitSnapshots({ kind: 'device' })
    return this.snapshot(instanceId, { kind: 'device' })
  }

  /**
   * An instance's credential changed outside its own sign-in (a saved key, another surface): what
   * holds the old one lets it go, a key saved for an instance signed out in Mousse signs it in
   * again, and the instance is checked again after any check already running.
   */
  private async credentialsChanged(instanceId: string, options: { refreshModels?: boolean } = {}): Promise<void> {
    // Processes started with the old credential stop holding it (Pi's agent: its auth.json too).
    const record = this.records.get(instanceId)
    await record?.runtime.credentialsChanged?.().catch((error) => console.warn('[harness] could not retire old credentials', { instanceId, error: errorText(error) }))
    // A call that saved nothing (a removed key, a failed check) leaves a sign-out as it is.
    const flagged = this.recordOrUndefined(instanceId)
    if (flagged && this.isSignedOut(flagged) && flagged.runtime.configured()) await this.reconnect(flagged).catch((error) => console.warn('[harness] could not clear a sign-out', { instanceId, error: errorText(error) }))
    // A check already running read the old credentials: wait for it, then check again.
    await this.probes.get(instanceId)?.probing
    await this.probe(instanceId, true, options)
  }

  private async remove(instanceId: string): Promise<void> {
    // Every provider is an entry like any other: removing deletes it, and it stays deleted (a
    // tombstone) until Add provider adds it back. The user's own CLI and its sign-in are never
    // touched; a model API's saved key is deleted (`removeSignsOut`).
    const record = this.record(instanceId, { allowDisabled: true })
    const state = this.probes.get(instanceId)
    // Sign-ins Mousse keeps in the instance's folder go first, with what used them stopped and
    // their tokens revoked; the folder is deleted only after that. When it fails the entry stays,
    // so removing it again retries.
    if (record.runtime.deleteCredentials) {
      try {
        await record.runtime.deleteCredentials()
      } catch (error) {
        harnessFail('operation_busy', `${this.displayName(record)} could not be removed: ${errorText(error)} Try removing it again.`, instanceId)
      }
    }
    // Shared installs stop counting this entry as a user; their files stay unless deleted.
    try {
      await record.runtime.release?.()
    } catch (error) {
      console.warn('[harness] could not release an install', { instanceId, error: errorText(error) })
    }
    // The entry and its tombstone are written first: when that write fails nothing else changes.
    this.instanceMap.removeEntry(instanceId)
    this.records.delete(instanceId)
    this.prefs.remove(instanceId)
    this.names.remove(instanceId)
    this.scopes.forgetInstance(instanceId)
    this.counters.forget(instanceId)
    this.facts.forget(instanceId)
    this.probes.delete(instanceId)
    // The state directory is Mousse's own (its settings and saved sessions) and goes with the
    // instance, once every runtime, check and operation still using it ends. A private home and
    // the sign-in in it stay (`removeStateDir`): signing out is what removes them.
    const removal: Removal = { dir: instanceStateDir(this.options.profileHome, instanceId), pending: 0 }
    this.removals.set(instanceId, removal)
    for (const operation of this.operations.values())
      if (operation.started.instanceId === instanceId) operation.cancel()
    const checks = [state?.probing, state?.accountCheck].flatMap((running) => {
      if (!running) return []
      removal.pending += 1
      return [running.catch(() => {}).finally(() => {
        removal.pending -= 1
        this.deleteRemoved()
      })]
    })
    // Then the saved key of a model API is deleted (it is shared by the profiles). The entry stays
    // removed whatever happens; a failure is reported once the removal is done. An Add of the same
    // id meanwhile calls off the folder's deletion above.
    let signOutFailure: unknown
    if (record.driver.removeSignsOut && record.runtime.signOut) {
      const signOut = (async () => {
        // Checked right before the key goes: an entry added back meanwhile keeps it.
        if (this.instanceMap.isRemoved(instanceId)) await record.runtime.signOut!()
      })()
      const settled = signOut.then(() => undefined, () => undefined)
      this.removing.set(instanceId, settled)
      try {
        await signOut
      } catch (error) {
        signOutFailure = error
      } finally {
        if (this.removing.get(instanceId) === settled) this.removing.delete(instanceId)
      }
    }
    // Chats running on it stop (on this runtime and on any older one still finishing turns); the
    // directory waits for them to end.
    void this.stopTurns(instanceId, record, 'removed').catch((error) => this.warnStop(record, error))
    this.retire(record)
    this.emitSnapshots({ kind: 'device' })
    // Checks end within their deadlines; stopped turns end as their runtime stops.
    await Promise.all(checks)
    if (signOutFailure)
      harnessFail('protocol', `${this.displayName(record)} was removed, but its saved key could not be deleted: ${errorText(signOutFailure)}`, instanceId)
  }

  private async configure(instanceId: string, patch: InstanceConfigPatch): Promise<InstanceSnapshot> {
    const record = this.record(instanceId, { allowDisabled: true })
    // An install in progress binds the entry to the source it installs when it ends.
    if (patch.source !== undefined && [...this.operations.values()].some((entry) => entry.started.instanceId === instanceId && entry.started.kind !== 'sign_in'))
      harnessFail('operation_busy', `${this.displayName(record)} is being installed. Wait for it to finish, then change its version.`, instanceId)
    if (record.builtIn && patch.home === 'private')
      harnessFail('unsupported', `The built-in ${record.driver.label} runs as you set it up. Add another instance for a separate home.`, instanceId)
    if (patch.setup !== undefined && (!record.driver.privateHomeFor || patch.setup !== (record.config.setup ?? 'existing')))
      harnessFail('unsupported', `${this.displayName(record)} keeps the setup it was added with. Add another entry for the other one.`, instanceId)
    // A runtime pinned to Mousse's own install runs exactly that: no executable, arguments or variables of the user's.
    if (record.runtime.pinned && (patch.binaryPath !== undefined || patch.args !== undefined || patch.env !== undefined))
      harnessFail('unsupported', `${this.displayName(record)} runs the Codex Mousse installed for it, with its own settings.`, instanceId)
    const homeRule = privateHomeRule(record.driver, record.config)
    // A sign-in that decides the home (Claude Code on an API key) stays the one the entry was added
    // with: the user's own setup never turns into a key entry, nor the other way round.
    if (patch.loginMethod !== undefined && homeRule !== privateHomeRule(record.driver, { ...record.config, loginMethod: patch.loginMethod || undefined }))
      harnessFail('unsupported', `${this.displayName(record)} keeps the sign-in it was added with. Add another entry for the other one.`, instanceId)
    if (patch.home === 'private' && homeRule === 'forbidden')
      harnessFail('unsupported', `${this.displayName(record)} cannot use a separate home.`, instanceId)
    if (patch.home === 'default' && homeRule === 'required')
      harnessFail('unsupported', `${this.displayName(record)} always runs in a home of its own.`, instanceId)
    if (patch.useOlderSettings) return this.useOlderSettings(record)
    if (patch.provider !== undefined)
      harnessFail('unsupported', `${this.displayName(record)} keeps the provider it was added with. Add another entry for another one.`, instanceId)
    if (patch.promptCacheHour !== undefined && !record.runtime.promptCacheHour)
      harnessFail('unsupported', `${record.driver.label} has no prompt cache setting Mousse could set.`, instanceId)
    const launch: CliProviderConfigPatch = {
      ...(patch.binaryPath !== undefined ? { binaryPath: patch.binaryPath } : {}),
      ...(patch.args !== undefined ? { args: patch.args } : {}),
      ...(patch.env !== undefined ? { env: patch.env } : {})
    }
    // An executable that cannot run, or args the runtime cannot pass: nothing is saved.
    if (Object.keys(launch).length && record.runtime.validateLaunch) {
      try {
        record.runtime.validateLaunch(launch)
      } catch (error) {
        harnessFail('override_not_found', errorText(error), instanceId)
      }
    }
    if (patch.telemetry !== undefined && (!telemetrySwitch(record.driver, record.config) || record.runtime.supportsTelemetry?.(patch.binaryPath) === false))
      harnessFail('unsupported', `${record.driver.label} has no telemetry switch Mousse could set.`, instanceId)
    // The three-step write: the instance first, then its vendor mirror, then the marker. A write
    // that stops between them is finished at the next start (`reconcileRow`).
    const config = this.applyConfigPatch(record.entry.config ?? {}, patch, record.driver)
    // A change that leaves the mirrored values as they were, on an instance in step with its vendor
    // file (a new name, a sign-in method), has nothing to mirror, whatever state that file is in.
    const fields = record.runtime.vendorMirror?.fields ?? []
    const mirrored = mirrorHash(instanceTuple(config, fields))
    const unchanged = mirrored === mirrorHash(instanceTuple(record.entry.config, fields)) && storedMarker(config) === mirrored
    this.storeConfig(record, config)
    this.settingsNotices.delete(instanceId)
    // A new name changes nothing a turn runs with: the runtime and its sessions stay.
    const runChanged = Object.keys(patch).some((key) => key !== 'displayName')
    if (runChanged) {
      this.counters.bumpConfig(instanceId)
      // A process started with the old launch settings or telemetry switch is replaced.
      if (Object.keys(launch).length || patch.telemetry !== undefined) record.runtime.launchChanged?.()
    }
    const failure = unchanged ? undefined : this.mirrorWrite(record, config)
    if (runChanged) void this.probe(instanceId, true)
    this.changed(instanceId)
    if (failure)
      harnessFail('protocol', `Saved, but ${this.displayName(record)}'s own settings file was not updated: ${errorText(failure)} Older Mousse versions keep the previous settings until it is.`, instanceId)
    return this.snapshot(instanceId, { kind: 'device' })
  }

  /**
   * "Use the older settings": the vendor file's values (an older Mousse changed them) replace the
   * instance's, and the marker records them. The vendor file is not written.
   */
  private useOlderSettings(record: InstanceRecord): InstanceSnapshot {
    const { instanceId } = record
    const mirror = record.runtime.vendorMirror
    if (!mirror) return harnessFail('unsupported', `${this.displayName(record)} has no older settings to use.`, instanceId)
    const vendor = mirror.read()
    if (vendor === 'unreadable') return harnessFail('protocol', `${this.displayName(record)}'s own settings file cannot be read.`, instanceId)
    const stored = record.entry.config ?? {}
    const before = instanceTuple(stored, mirror.fields)
    this.storeConfig(record, { ...stored, ...tupleConfig(vendor, mirror.fields), [MIRROR_MARKER_KEY]: mirrorHash(vendor) })
    this.settingsNotices.delete(instanceId)
    this.appliedVendorTuple(record, before, vendor)
    void this.probe(instanceId, true)
    this.changed(instanceId)
    return this.snapshot(instanceId, { kind: 'device' })
  }

  /** The instance took the vendor file's tuple: what runs and, when the sign-out moved, the account move on. */
  private appliedVendorTuple(record: InstanceRecord, before: MirrorTuple, vendor: MirrorTuple): void {
    const fields = record.runtime.vendorMirror?.fields ?? []
    const changed = changedFields(before, vendor, fields)
    if (!changed.length) return
    this.counters.bumpConfig(record.instanceId)
    if (changed.some((field) => field !== 'signedOut')) record.runtime.launchChanged?.()
    if (changed.includes('signedOut')) this.counters.bumpAccount(record.instanceId)
  }

  // -- Instance config and its vendor mirror ------------------------------------------------------

  /**
   * Whether the instance is signed out in Mousse (its config's flag). An instance that is not an
   * entry of the profile (removed, or never added) counts as signed out too, so its vendor service
   * neither checks its sign-in nor runs anything for it (usage, models).
   */
  signedOutInMousse(instanceId: string): boolean {
    if (!Object.prototype.hasOwnProperty.call(this.instanceMap.list(), instanceId)) return true
    const record = this.records.get(instanceId) ?? this.recordOrUndefined(instanceId)
    return record ? this.isSignedOut(record) : true
  }

  /**
   * A vendor service's own state changed outside a request (a sign-in revoked in the background, an
   * install finished): the instance is checked again and its snapshot published.
   */
  vendorStateChanged(instanceId: string): void {
    if (this.stopped || !this.recordOrUndefined(instanceId)) return
    void this.probe(instanceId, true)
      .catch(() => undefined)
      .then(() => this.emitSnapshots({ kind: 'device' }))
  }

  /** The model catalogue changed (a background refresh): clients reading the listings read them again. */
  catalogChanged(): void {
    this.emitSnapshots({ kind: 'device' })
  }

  /** The instance's launch settings, from its config: what its vendor service starts with. */
  /** The model route an entry runs on (its config's), read by a vendor service built before the entry. */
  modelRouteFor(instanceId: string): CodexModelRoute | undefined {
    return (this.records.get(instanceId) ?? this.recordOrUndefined(instanceId))?.config.modelRoute
  }

  launchFor(instanceId: string): StoredCliConfig {
    const config = (this.records.get(instanceId) ?? this.recordOrUndefined(instanceId))?.config
    if (!config) return {}
    return {
      ...(config.binaryPath ? { binaryPath: config.binaryPath } : {}),
      ...(config.args?.length ? { args: [...config.args] } : {}),
      ...(config.env && Object.keys(config.env).length ? { env: { ...config.env } } : {})
    }
  }

  private isSignedOut(record: InstanceRecord): boolean {
    return record.config.signedOutInMousse === true
  }

  /** What the card shows for an instance signed out in Mousse. */
  private signedOutReading(record: InstanceRecord): AuthReading {
    const methodLabel = methodLabelOf(record.driver, record.config)
    return {
      state: 'signed_out',
      ...(methodLabel ? { methodLabel } : {}),
      message: this.ownsSignIn(record) ? 'Signed out in Mousse.' : `Signed out in Mousse. Your ${record.driver.label} sign-in on this computer is unchanged.`
    }
  }

  /** Dispatch on an instance signed out in Mousse is refused before anything starts. */
  private refuseSignedOut(record: InstanceRecord): void {
    if (this.isSignedOut(record))
      harnessFail('signed_out', `${this.displayName(record)} is signed out in Mousse. Sign in again in Settings → Providers.`, record.instanceId)
  }

  /**
   * The one check every dispatch passes (`bind`, every attempt in `admitTurn`, `oneShot`): the
   * instance is not signed out in Mousse, and a program whose abilities were proven for one
   * executable is still that executable.
   */
  private admissionGate(record: InstanceRecord): void {
    this.refuseSignedOut(record)
    this.refuseChangedBinary(record)
  }

  /**
   * A driver whose abilities are proven per executable (`binaryBoundCaps`) runs only on the executable
   * its last check read: one fresh stat per admission tells whether it is still the one there. A
   * changed executable never runs on the old reading: the turn is refused and the instance checked
   * again.
   */
  private refuseChangedBinary(record: InstanceRecord): void {
    if (!record.driver.binaryBoundCaps) return
    const probed = this.probes.get(record.instanceId)?.lastGood?.fingerprint
    if (!probed) return
    if (sameBinary(fingerprintOf(probed.path), probed)) return
    this.checkAgainSoon(record.instanceId)
    harnessFail('binding_stale', `The ${this.displayName(record)} program changed, so Mousse is checking it again. Send the message again in a moment.`, record.instanceId)
  }

  private checkAgainSoon(instanceId: string): void {
    if (!this.stopped) queueMicrotask(() => void this.probe(instanceId, true).catch(() => undefined))
  }

  /** An entry a Mousse update retired runs nothing until it moved (a binding from before included). */
  private refuseRetired(record: InstanceRecord): void {
    const prompt = retiredPrompt(record.driver, record.instanceId, record.config)
    if (prompt) throw retiredError(this.displayName(record), prompt, record.instanceId)
  }

  /**
   * An entry of a kind Mousse no longer runs (`HarnessDriver.replacedBy`) is refused with where to go, before it reads
   * as turned off: turning it on would not help. An unknown id is left to the caller.
   */
  private refuseReplacedId(instanceId: string): void {
    const entry = this.instanceMap.get(instanceId)
    const driver = entry && this.drivers.get(entry.driver)
    if (!entry || !driver?.replacedBy) return
    const name = this.storedName(instanceId, entry)
    throw harnessAppError({
      code: 'provider_retired',
      message: `${name} no longer runs in Mousse: ${driver.replacedBy} replaced it. Choose ${driver.replacedBy} or another model to keep chatting. Your chats stay.`,
      instanceId
    })
  }

  /** `refuseRetired` for an instance id, turned off or not (an unknown id is left to the caller). */
  private refuseRetiredId(instanceId: string): void {
    const entry = this.instanceMap.get(instanceId)
    const driver = entry && this.drivers.get(entry.driver)
    if (!driver?.retired?.(instanceId)) return
    const record = this.recordOrUndefined(instanceId)
    if (record) this.refuseRetired(record)
  }

  /** Stores the instance's config (one write) and keeps the record's copy in step with it. */
  private storeConfig(record: InstanceRecord, config: Record<string, unknown>): void {
    const entry = { ...(this.instanceMap.list()[record.instanceId] ?? record.entry), config }
    this.instanceMap.setEntry(record.instanceId, entry)
    this.noteStored(record, config, entry.enabled)
  }

  private noteStored(record: InstanceRecord, config: Record<string, unknown>, enabled = record.entry.enabled): void {
    record.entry = { ...record.entry, enabled, config }
    record.config = record.driver.decodeConfig(config, record.instanceId)
    // A newer runtime of the instance reads the same config.
    const current = this.records.get(record.instanceId)
    if (current && current !== record) {
      current.entry = { ...current.entry, enabled, config }
      current.config = current.driver.decodeConfig(config, current.instanceId)
    }
  }

  /** The instance's stored config now (a sign-in may have saved a launch setting meanwhile). */
  private storedConfig(record: InstanceRecord): Record<string, unknown> {
    return { ...(this.instanceMap.list()[record.instanceId]?.config ?? record.entry.config ?? {}) }
  }

  /**
   * Steps 2 and 3 of a change: the vendor mirror gets the instance's tuple, then the marker records
   * it. Returns the failure of step 2 (the vendor file cannot be saved): the marker then stays, and
   * the next start finishes the write. Nothing to do for an instance without a mirror, or when both
   * sides already hold the tuple.
   */
  private mirrorWrite(record: InstanceRecord, config: Record<string, unknown>): unknown {
    const mirror = record.runtime.vendorMirror
    if (!mirror) return undefined
    const tuple = instanceTuple(config, mirror.fields)
    const hash = mirrorHash(tuple)
    const vendor = mirror.read()
    if (storedMarker(config) === hash && vendor !== 'unreadable' && mirrorHash(vendor) === hash) return undefined
    try {
      mirror.write(tuple)
    } catch (error) {
      return error
    }
    try {
      this.storeConfig(record, { ...config, [MIRROR_MARKER_KEY]: hash })
    } catch (error) {
      // Both sides hold the tuple; the next start records the marker (in sync).
      console.warn('[harness] could not record a mirrored write', { instanceId: record.instanceId, error: errorText(error) })
    }
    return undefined
  }

  /**
   * Steps 2 and 3 for a sign-out or reconnect. While a conflict with an older version's settings
   * is open, only the flag goes to the vendor file and the marker stays: the older values survive
   * for "Use the older settings", and the next start still reports the conflict.
   */
  private mirrorSignOut(record: InstanceRecord, config: Record<string, unknown>): unknown {
    const mirror = record.runtime.vendorMirror
    if (!mirror || this.settingsNotices.get(record.instanceId)?.kind !== 'older_conflict') return this.mirrorWrite(record, config)
    if (!mirror.fields.includes('signedOut')) return undefined
    const vendor = mirror.read()
    if (vendor === 'unreadable') return new Error("The provider's own settings file cannot be read.")
    const { signedOut: _previous, ...launch } = vendor
    try {
      mirror.write({ ...launch, ...(config.signedOutInMousse === true ? { signedOut: true as const } : {}) })
    } catch (error) {
      return error
    }
    return undefined
  }

  /** Sets or clears the instance's sign-out flag with the three-step write. */
  private setSignedOut(record: InstanceRecord, signedOut: boolean): unknown {
    const config = { ...this.storedConfig(record), signedOutInMousse: signedOut }
    this.storeConfig(record, config)
    return this.mirrorSignOut(record, config)
  }

  /**
   * Signs an instance signed out in Mousse in again: the flag clears (and its mirror), and its
   * account moves on so nothing bound before the sign-out resumes.
   */
  private async reconnect(record: InstanceRecord): Promise<void> {
    const failure = this.setSignedOut(record, false)
    this.counters.bumpAccount(record.instanceId)
    if (failure) console.warn('[harness] could not mirror a sign-in to the settings file', { instanceId: record.instanceId, error: errorText(failure) })
    this.emitSnapshots({ kind: 'device' })
  }

  /**
   * At start, before any probe: every instance with a vendor mirror is brought in step with it
   * (`reconcileRow`). An unreadable vendor file is left alone (its card shows the error); an
   * unreadable instance map skips everything until the next start.
   */
  private reconcileVendorMirrors(): void {
    let entries: Record<string, ProviderInstanceConfig>
    try {
      entries = this.instanceMap.list()
    } catch {
      return
    }
    if (this.instanceMap.storeError()) return
    for (const [instanceId, entry] of Object.entries(entries)) {
      if (!this.drivers.get(entry.driver)?.mirrorsVendorFile) continue
      try {
        this.reconcile(this.record(instanceId, { allowDisabled: true }))
      } catch (error) {
        console.warn('[harness] could not reconcile an instance with its settings file', { instanceId, error: errorText(error) })
      }
    }
  }

  private reconcile(record: InstanceRecord): void {
    const mirror = record.runtime.vendorMirror
    if (!mirror) return
    const vendor = mirror.read()
    if (vendor === 'unreadable') return
    const { fields } = mirror
    const vendorHash = mirrorHash(vendor)
    let stored = { ...(record.entry.config ?? {}) }
    const marker = storedMarker(stored)
    let instance = instanceTuple(stored, fields)
    let row = reconcileRow(mirrorHash(instance), vendorHash, marker)
    // A vendor file deleted since the last write (the settings error says "fix or remove the file")
    // is no older version's change: the instance's values are written back, with no notice.
    if (marker !== undefined && mirror.exists?.() === false) row = mirrorHash(instance) === vendorHash ? 'in_sync' : 'finish_write'
    if (row === 'first_copy') {
      // Only what the instance never set comes over; the vendor file is not changed by the copy.
      const copied = tupleConfig(vendor, fields)
      for (const field of unsetFields(stored, fields)) {
        const key = field === 'signedOut' ? 'signedOutInMousse' : field
        stored[key] = copied[key]
      }
      stored = { ...stored, [MIRROR_MARKER_KEY]: vendorHash }
      this.storeConfig(record, stored)
      instance = instanceTuple(stored, fields)
      row = mirrorHash(instance) === vendorHash ? 'in_sync' : 'finish_write'
    }
    switch (row) {
      case 'in_sync':
        if (storedMarker(stored) !== vendorHash) this.storeConfig(record, { ...stored, [MIRROR_MARKER_KEY]: vendorHash })
        return
      case 'finish_write': {
        const failure = this.mirrorWrite(record, stored)
        if (failure) console.warn('[harness] could not finish writing a settings file', { instanceId: record.instanceId, error: errorText(failure) })
        return
      }
      case 'older_changed': {
        const changed = changedFields(instance, vendor, fields)
        this.storeConfig(record, { ...stored, ...tupleConfig(vendor, fields), [MIRROR_MARKER_KEY]: vendorHash })
        this.appliedVendorTuple(record, instance, vendor)
        this.settingsNotices.set(record.instanceId, {
          kind: 'older_applied',
          message: `Settings changed in an older Mousse version were applied: ${fieldLabels(changed)}.`
        })
        return
      }
      case 'conflict':
        this.settingsNotices.set(record.instanceId, {
          kind: 'older_conflict',
          message: "An older Mousse version changed this provider's settings. Mousse is using this version's."
        })
        return
    }
  }

  /** The stored `config` of an added instance after a patch (unknown fields kept). */
  private applyConfigPatch(stored: Record<string, unknown>, patch: InstanceConfigPatch, driver: HarnessDriver): Record<string, unknown> {
    const config: Record<string, unknown> = { ...stored }
    if (patch.displayName !== undefined) setOrDelete(config, 'displayName', patch.displayName?.trim() || undefined)
    if (patch.home !== undefined) config.home = patch.home
    if (patch.setup !== undefined) config.setup = patch.setup
    // A cleared launch setting is stored as `null` ("set to the default"), never deleted, so it is
    // told apart from one never set (`harness/vendorMirror`).
    if (patch.binaryPath !== undefined) config.binaryPath = patch.binaryPath?.trim() || null
    if (patch.args !== undefined) config.args = patch.args.length ? [...patch.args] : null
    if (patch.env !== undefined) config.env = Object.keys(patch.env).length ? { ...patch.env } : null
    if (patch.loginMethod !== undefined) setOrDelete(config, 'loginMethod', patch.loginMethod || undefined)
    if (patch.telemetry !== undefined) config.telemetry = patch.telemetry
    if (patch.promptCacheHour !== undefined) setOrDelete(config, 'promptCacheHour', patch.promptCacheHour ?? undefined)
    // The removed engine setting (Advanced → Engine) is dropped on the first write after it.
    delete config.engine
    if (patch.source !== undefined) {
      // Only a driver that reads registry sources takes one (it validates every value itself).
      if (driver.decodeConfig({ source: patch.source }).source?.kind !== 'registry')
        harnessFail('unsupported', `${driver.label} cannot install agents from the ACP registry.`)
      config.source = { ...patch.source }
      delete config.binaryPath
    }
    // The home follows the driver's rule for the patched config: required, allowed or forbidden.
    const rule = privateHomeRule(driver, driver.decodeConfig({ ...config, home: undefined }))
    if (rule === 'required') config.home = 'private'
    else if (rule === 'forbidden' && config.home !== undefined) config.home = 'default'
    // An instance with its own home runs as the account signed in there: its configured variables
    // cannot point it at another home or hand it another credential (`ownedLaunchEnv`).
    if (config.home === 'private' && (patch.args !== undefined || patch.home !== undefined)) {
      const [key] = reservedLaunchKeys(driver.kind, Array.isArray(config.args) ? (config.args as string[]) : undefined)
      if (key)
        harnessFail('unsupported', `The launch argument that sets ${key} is not passed to a ${driver.label} instance with its own home: it would move this account's sign-in or state, or send it somewhere else. Remove it from the arguments.`)
    }
    if (config.home === 'private' && (patch.env !== undefined || patch.home !== undefined)) {
      for (const name of Object.keys((config.env ?? {}) as Record<string, unknown>)) {
        const reserved = reservedEnvName(driver.kind, name)
        if (reserved?.kind === 'home')
          harnessFail('unsupported', `Mousse sets ${reserved.variable} for this ${driver.label} instance, so it cannot be set here. Remove it from the variables.`)
        if (reserved)
          harnessFail('unsupported', `${reserved.variable} is not passed to a ${driver.label} instance with its own home: it signs in to its own account. Remove it from the variables.`)
      }
    }
    return config
  }

  private async move(fromId: string, toId: string, options: { copyKey?: boolean } = {}): Promise<MoveResult> {
    const from = this.record(fromId, { allowDisabled: true })
    const to = this.record(toId, { allowDisabled: true })
    const providerId = piProviderIdOf(fromId)
    const agent = (this.options.foldedInto ?? foldedInto)(providerId)
    // Only an entry of the kind the API moves to takes it: an Anthropic key goes to Claude Code on a
    // key of its own, in a home of its own (one stored without it runs nothing), never to the user's
    // own Claude Code.
    const narrowed = Boolean(foldedTarget(providerId))
    if (fromId === toId || !agent || to.driver.kind !== agent || !acceptsMove(providerId, to.entry.config) || (narrowed && (to.builtIn || !to.env.home)))
      harnessFail('unsupported', `${this.displayName(from)} cannot move to ${this.displayName(to)}.`, fromId)
    if (from.config.movedTo) harnessFail('unsupported', `${this.displayName(from)} has already moved.`, fromId)
    // Two moves of one entry (the card's dialog and a chat's, or two windows) never run together:
    // the second would split the defaults and the pinned chats across two targets.
    if (this.moving.has(fromId)) harnessFail('unsupported', `${this.displayName(from)} is already being moved.`, fromId)
    this.moving.add(fromId)
    try {
      return await this.moveEntry(from, to, options)
    } finally {
      this.moving.delete(fromId)
    }
  }

  private async moveEntry(from: InstanceRecord, to: InstanceRecord, options: { copyKey?: boolean }): Promise<MoveResult> {
    const fromId = from.instanceId
    const toId = to.instanceId
    // A retired entry moves only onto a route that works now (signed in on its own, or with the
    // entry's API key copied over), and its old sign-in goes last, after the move is saved.
    const retiring = retiredPrompt(from.driver, fromId, from.config) !== undefined
    // A sign-out of the target started during the move (another window) is never undone by it.
    const signOutsBefore = this.signOutsStarted.get(toId) ?? 0
    const signedOutMeanwhile = () => (this.signOutsStarted.get(toId) ?? 0) !== signOutsBefore
    const signedOutMessage = () => `${this.displayName(to)} was signed out during the move. Nothing moved${options.copyKey ? `, and ${this.displayName(from)} keeps its key` : ''}.`
    if (retiring && !to.entry.enabled) harnessFail('unsupported', `Turn on ${this.displayName(to)} first, then move ${this.displayName(from)} to it. Nothing moved.`, toId)
    if (retiring && options.copyKey) {
      // The key goes only to a target that is installed: a copy cannot make anything else run.
      await this.probe(toId, true)
      const install = this.probes.get(toId)?.result?.install
      if (install === 'not_installed' || install === 'broken')
        harnessFail('signed_out', `Install ${this.displayName(to)} first, then move ${this.displayName(from)} to it. Nothing moved.`, toId)
    }
    // The key goes over first: when it cannot, nothing has moved yet.
    if (options.copyKey) {
      const key = await from.runtime.exportApiKey?.()
      if (!key) harnessFail('unsupported', `${this.displayName(from)} has no saved API key to copy.`, fromId)
      if (!to.runtime.adoptApiKey) harnessFail('unsupported', `${this.displayName(to)} cannot take an API key.`, toId)
      await to.runtime.adoptApiKey(key)
      // A sign-out of the target while its key was copied wins: the sign-out stands, nothing moves,
      // and the old entry keeps its key.
      if (signedOutMeanwhile()) harnessFail('signed_out', signedOutMessage(), toId)
      // A key it now holds signs an entry signed out in Mousse in again (and moves its account on).
      const current = this.recordOrUndefined(toId) ?? to
      if (this.isSignedOut(current)) await this.reconnect(current)
      else this.counters.bumpAccount(toId)
      if (!retiring) void this.probe(toId, true)
    }
    if (retiring) {
      await this.probe(toId, true)
      // Installed, signed in, and not signed out in Mousse: a chat on it can run now. Otherwise
      // nothing moves, and the old entry keeps its sign-in (a copied key stays on the target too).
      const target = this.record(toId, { allowDisabled: true })
      if (!target.runtime.configured() || this.isSignedOut(target))
        harnessFail(
          'signed_out',
          options.copyKey
            ? `The API key was saved to ${this.displayName(target)}, but it cannot run yet. Install and sign in to it, then move ${this.displayName(from)} again. Nothing moved, and ${this.displayName(from)} keeps its key.`
            : `Install and sign in to ${this.displayName(target)} first, then move ${this.displayName(from)} to it. Nothing moved.`,
          toId
        )
    }
    if (signedOutMeanwhile()) harnessFail('signed_out', signedOutMessage(), toId)
    // Turned off, never deleted: an older build can still turn it back on. A save that fails throws
    // here, before anything else changed: the old sign-in is still there and the entry still works.
    this.instanceMap.setEntry(fromId, { ...from.entry, enabled: false, config: { ...(from.entry.config ?? {}), movedTo: toId } })
    const llmProvider = legacyProviderForInstance(toId, to.entry) ?? ''
    const model = (pick: ModelPick) => this.movedModel(toId, pick.model, pick.effort)
    const rewritten = [
      ...this.options.defaults?.rewrite(fromId, { instanceId: toId, llmProvider, model }) ?? [],
      ...this.scopes.moveDefaults(fromId, toId, model).map(({ projectId, from: before, to: after }) =>
        `Project default (${projectId})${before !== after ? `: ${this.modelName(toId, after)} instead of ${this.modelName(fromId, before)}` : ''}`)
    ]
    const oldSignIn = retiring ? await this.dropOldSignIn(from) : undefined
    this.changed(fromId)
    return { from: fromId, to: toId, rewritten, ...(oldSignIn ? { oldSignIn } : {}) }
  }

  /**
   * Deletes the old sign-in of a moved entry, after the move is saved. The sign-in belongs to the
   * whole device, so it stays while another profile still has an unmoved entry using it. A deletion
   * that fails leaves the move standing and a stale credential nobody uses.
   */
  private async dropOldSignIn(from: InstanceRecord): Promise<NonNullable<MoveResult['oldSignIn']>> {
    if (this.options.otherProfilesUse?.(from.instanceId)) return 'kept_shared'
    try {
      if (!from.runtime.signOut) return 'remains'
      await from.runtime.signOut()
      this.counters.bumpAccount(from.instanceId)
      this.emitSnapshots({ kind: 'device' })
      return 'removed'
    } catch (error) {
      console.warn('[harness] the old sign-in of a moved entry could not be deleted', { instanceId: from.instanceId, message: errorText(error) })
      return 'remains'
    }
  }

  private async setEnabled(instanceId: string, enabled: boolean): Promise<InstanceSnapshot> {
    const record = this.record(instanceId, { allowDisabled: true })
    if (enabled && record.driver.replacedBy)
      harnessFail('unsupported', `${this.displayName(record)} no longer runs in Mousse, so it stays off. Use ${record.driver.replacedBy} instead.`, instanceId)
    const wasEnabled = record.entry.enabled
    // The switch is what was asked: a replaced entry turned off on purpose stays off for an older build too.
    this.instanceMap.setEntry(instanceId, { ...record.entry, enabled }, { switchSet: true })
    if (enabled) {
      // Attempts a turn off cancelled stay cancelled; new ones wait for its stops to drain (`admitTurn`).
      delete record.stopped
    } else void this.stopTurns(instanceId, record, 'disabled').catch((error) => this.warnStop(record, error))
    this.changed(instanceId)
    const snapshot = this.snapshot(instanceId, { kind: 'device' })
    if (enabled) void this.probe(instanceId, false, { refreshModels: !wasEnabled })
    return snapshot
  }

  private async signOut(instanceId: string): Promise<InstanceSnapshot> {
    const record = this.record(instanceId, { allowDisabled: true })
    if (!record.runtime.signOut) harnessFail('unsupported', 'This provider has no sign-out.', instanceId)
    // Counted first: a move copying a key to this instance meanwhile sees it and stops (`moveEntry`).
    this.signOutsStarted.set(instanceId, (this.signOutsStarted.get(instanceId) ?? 0) + 1)
    // 1. The flag first: from here on nothing is admitted on the instance (fail closed).
    const config = { ...this.storedConfig(record), signedOutInMousse: true }
    this.storeConfig(record, config)
    // 2. The runtime's own sign-out (stop turns, drop sessions, revoke what Mousse holds), then the
    // vendor mirror, even when the runtime's sign-out failed: the flag stays and is mirrored.
    let failure: unknown
    try {
      await record.runtime.signOut()
    } catch (error) {
      failure = error
    }
    // Read again: a change saved while the runtime signed out (a configure, an install dropping a
    // manual path) is kept, and goes to the runtime that serves the instance now.
    const current = this.recordOrUndefined(instanceId)
    const mirrorFailure = current ? this.mirrorSignOut(current, { ...this.storedConfig(current), signedOutInMousse: true }) : undefined
    if (mirrorFailure) console.warn('[harness] could not mirror a sign-out to the settings file', { instanceId, error: errorText(mirrorFailure) })
    // 3. Nothing bound before the sign-out resumes, and the card reads signed out.
    this.counters.bumpAccount(instanceId)
    await this.probe(instanceId, true)
    this.emitSnapshots({ kind: 'device' })
    if (failure) throw failure
    return this.snapshot(instanceId, { kind: 'device' })
  }

  private async refreshModels(instanceId: string): Promise<InstanceSnapshot> {
    this.record(instanceId, { allowDisabled: true })
    await this.refreshModelsOf(instanceId)
    return this.snapshot(instanceId, { kind: 'device' })
  }

  /**
   * Refreshes every enabled instance's models, two at a time. Pi providers share one catalog
   * refresh, so it runs once and its outcome counts for each of them.
   */
  private async refreshAllModels(): Promise<ModelRefreshResult[]> {
    const entries = Object.entries(this.instanceMap.list()).filter(([, entry]) => entry.enabled)
    let pi: Promise<void> | undefined
    return Promise.all(entries.map(async ([instanceId, entry]): Promise<ModelRefreshResult> => {
      const result = (outcome: ModelRefreshResult['outcome'], message?: string): ModelRefreshResult =>
        ({ instanceId, outcome, ...(message ? { message } : {}), snapshot: this.snapshot(instanceId, { kind: 'device' }) })
      try {
        const retired = this.retiredSkip(instanceId)
        if (retired) return result('skipped', retired)
        if (entry.driver === 'pi') {
          pi ??= this.refreshModelsOf(instanceId)
          await pi
        } else {
          if (!this.probes.get(instanceId)?.result) await this.probe(instanceId, false)
          const reason = this.modelRefreshSkip(instanceId)
          if (reason) return result('skipped', reason)
          await this.refreshModelsOf(instanceId)
        }
        const error = this.probes.get(instanceId)?.models?.error
        return error ? result('failed', error) : result('refreshed')
      } catch (error) {
        return result('failed', errorText(error))
      }
    }))
  }

  /**
   * Why an instance's models are left alone now, or undefined when they may be refreshed. Used by
   * the schedule and by "Refresh models" for all: a refresh starts a short-lived CLI or agent
   * session, which must not meet a running chat, an install, or a sign-in that is not there.
   */
  private modelRefreshSkip(instanceId: string): string | undefined {
    const entry = this.instanceMap.list()[instanceId]
    if (!entry?.enabled) return 'Turned off'
    const record = this.recordOrUndefined(instanceId)
    if (!record || record.stopped) return 'Turned off'
    const retired = this.retiredSkip(instanceId)
    if (retired) return retired
    const auth = this.probes.get(instanceId)?.lastGood?.auth.state
    if (this.isSignedOut(record) || (auth !== 'signed_in' && auth !== 'not_required')) return 'Not signed in'
    if (record.active > 0) return 'A chat is running'
    const operation = [...this.operations.values()].find((operation) => operation.started.instanceId === instanceId)
    if (operation?.started.kind === 'sign_in') return 'Signing in'
    if (operation || record.runtime.installState?.().installing === true) return 'Being installed'
    return undefined
  }

  /** Why a retired or replaced entry's models are left alone, or undefined for any other. */
  private retiredSkip(instanceId: string): string | undefined {
    const record = this.recordOrUndefined(instanceId)
    if (record?.driver.replacedBy) return `Replaced by ${record.driver.replacedBy}`
    return record && retiredPrompt(record.driver, instanceId, record.config) ? 'Retired by this update' : undefined
  }

  /**
   * One refresh of an instance's list, queued behind the others (`MODEL_REFRESH_CONCURRENCY` run
   * at once). A refresh that fails is recorded on the instance, never thrown. When `when` is set,
   * the instance is checked again once its turn comes and is left alone if it no longer qualifies.
   */
  private refreshModelsOf(instanceId: string, when?: { minAgeMs: number; reason: 'schedule' | 'upgrade' | 'desktop' | 'setup' }): Promise<void> {
    const running = this.modelRefreshes.get(instanceId)
    if (running) return running
    const job = this.withModelSlot(async () => {
      if (this.stopped) return
      const record = this.recordOrUndefined(instanceId)
      // A retired entry's models are never fetched: nothing reads its sign-in.
      if (!record || this.retiredSkip(instanceId)) return
      if (when) {
        if (when.reason === 'setup' && !record.runtime.refreshModels) return
        if (!this.probes.get(instanceId)?.result) await this.probe(instanceId, false, { quiet: true })
        if (this.stopped || this.modelRefreshSkip(instanceId) || this.modelsAgeMs(record) < when.minAgeMs) return
      }
      const state = this.probeState(instanceId)
      try {
        await record.runtime.refreshModels?.(this.cwd())
        const stamped = record.runtime.modelsRefreshedAt?.()
        // A runtime that keeps its own stamp says when it listed (nothing listed, nothing stamped).
        state.models = record.runtime.modelsRefreshedAt
          ? { ...(stamped ? { live: true, refreshedAt: stamped } : {}) }
          : { live: true, refreshedAt: new Date(this.now()).toISOString() }
        this.captureFacts(record)
      } catch (error) {
        state.models = { ...state.models, error: errorText(error) }
      }
      if (when) console.info('[harness] model refresh', { instanceId, reason: when.reason, ...(state.models?.error ? { error: state.models.error } : { refreshedAt: state.models?.refreshedAt }) })
      if (!this.stopped) this.changed(instanceId)
    }).finally(() => {
      this.modelRefreshes.delete(instanceId)
    })
    this.modelRefreshes.set(instanceId, job)
    return job
  }

  /** How long ago the instance's list was updated; infinite when it never was (a fallback list). */
  private modelsAgeMs(record: InstanceRecord): number {
    const stamp = record.runtime.modelsRefreshedAt ? record.runtime.modelsRefreshedAt() : this.probes.get(record.instanceId)?.models?.refreshedAt
    const at = stamp ? Date.parse(stamp) : NaN
    return Number.isFinite(at) ? Math.max(0, this.now() - at) : Infinity
  }

  private async withModelSlot<T>(job: () => Promise<T>): Promise<T> {
    // A finished job hands its slot to the next one waiting, so the count stays at the limit.
    if (this.modelSlots >= MODEL_REFRESH_CONCURRENCY) await new Promise<void>((resolve) => this.modelWaiting.push(resolve))
    else this.modelSlots += 1
    try {
      return await job()
    } finally {
      const next = this.modelWaiting.shift()
      if (next) next()
      else this.modelSlots -= 1
    }
  }

  /**
   * Keeps every provider's model list fresh without anyone clicking: a pass shortly after start-up
   * for lists older than the interval, then one every `MODEL_REFRESH_INTERVAL_MS` (3 hours). A pass
   * queues each enabled, signed-in instance that has no chat running and was not refreshed in the
   * last half interval; the rest wait for the next pass. Pi providers have their own 5-minute cycle
   * (`ProviderAuthService`) and are not part of this one. The timers are unref'd and stop with the
   * gateway.
   *
   * Antigravity is part of the schedule on purpose. Its `refreshModels` starts a whole agent
   * session, which is why background health checks must never call it; the schedule is not a
   * health check, runs rarely, and only when the instance is signed in and idle, and it shares the
   * two-at-a-time limit with the others.
   */
  startModelRefreshSchedule(): void {
    if (this.stopped || this.modelSchedule) return
    const override = Number(process.env[MODEL_REFRESH_INTERVAL_ENV])
    const intervalMs = Number.isFinite(override) && override > 0 ? override : MODEL_REFRESH_INTERVAL_MS
    // The first pass leaves lists younger than the interval alone. Later passes also pick up
    // lists the previous pass refreshed just under an interval ago.
    const interval = setInterval(() => this.refreshModelPass(intervalMs / 2, 'schedule'), intervalMs)
    const startup = setTimeout(() => this.refreshModelPass(intervalMs, 'schedule'), Math.min(MODEL_REFRESH_STARTUP_DELAY_MS, intervalMs))
    // Newest published versions, for the update button: the cache decides when a lookup is due.
    const latest = setInterval(() => this.refreshLatest(Object.keys(this.instanceMap.list())), LATEST_CHECK_INTERVAL_MS)
    interval.unref?.()
    startup.unref?.()
    latest.unref?.()
    this.modelSchedule = { interval, startup, latest, intervalMs }
  }

  /** A desktop can start while its profile and the service have been running for hours. */
  private refreshStaleModelsOnDesktopOpen(): void {
    const now = this.now()
    if (now - this.lastDesktopModelRefresh < DESKTOP_MODEL_REFRESH_INTERVAL_MS) return
    this.lastDesktopModelRefresh = now
    this.refreshModelPass(DESKTOP_MODEL_REFRESH_INTERVAL_MS, 'desktop')
  }

  private refreshModelPass(minAgeMs: number, reason: 'schedule' | 'desktop'): void {
    if (this.stopped) return
    for (const [instanceId, entry] of Object.entries(this.instanceMap.list())) {
      // Pi already refreshes independently on the shared catalog's five-minute cycle.
      if (!entry.enabled || entry.driver === 'pi') continue
      void this.refreshModelsOf(instanceId, { minAgeMs, reason }).catch((error) => console.warn('[harness] background model refresh failed', { instanceId, reason, error: errorText(error) }))
    }
  }

  /** A refresh already underway may have read the credential from before setup. */
  private refreshAfterSetup(instanceId: string): void {
    if (this.stopped) return
    void Promise.resolve(this.modelRefreshes.get(instanceId))
      .catch(() => undefined)
      .then(() => this.refreshModelsOf(instanceId, { minAgeMs: 0, reason: 'setup' }))
      .catch((error) => console.warn('[harness] model refresh after provider setup failed', { instanceId, error: errorText(error) }))
  }

  /** A probe found another program than before: list its models now, when the instance qualifies. */
  private refreshAfterUpgrade(instanceId: string): void {
    if (this.stopped || this.instanceMap.list()[instanceId]?.driver === 'pi') return
    void this.refreshModelsOf(instanceId, { minAgeMs: 0, reason: 'upgrade' }).catch((error) => console.warn('[harness] model refresh after an upgrade failed', { instanceId, error: errorText(error) }))
  }

  // -- Operations -------------------------------------------------------------------------------

  /**
   * Installs or updates through the runtime's own install, or, given `ownerCommand`, updates a CLI
   * Mousse did not install by running its owner's update command (`claude update`, npm, brew). A
   * `rollback` restores the version Mousse's own install kept, or runs the owner's command that installs
   * `target`, an earlier version.
   */
  private async install(instanceId: string, kind: 'install' | 'update' | 'rollback', ownerCommand?: string, target?: string): Promise<ProviderOperationStarted> {
    const record = this.record(instanceId, { allowDisabled: true })
    const runtime = record.runtime
    const abort = new AbortController()
    const work: DriverRuntime['install'] = ownerCommand
      ? (onProgress) => this.runOwnerUpdate(record, ownerCommand, abort.signal, (message) => onProgress({ message }), target)
      : kind === 'rollback'
        ? runtime.restoreInstall?.bind(runtime)
        : runtime.install?.bind(runtime)
    if (!work) return harnessFail('unsupported', `Mousse cannot install ${record.driver.label}. Install it yourself, then check again.`, instanceId)
    if ([...this.operations.values()].some((entry) => entry.started.instanceId === instanceId && entry.started.kind !== 'sign_in'))
      return harnessFail('operation_busy', `${record.driver.label} is already being installed.`, instanceId)
    const started: ProviderOperationStarted = { operationId: randomUUID(), instanceId, kind }
    // An owner's update replaces one executable for every entry that runs it. Another entry's Update
    // joins the one underway (its row follows it) instead of running the command on the same file.
    const executable = ownerCommand ? this.probes.get(instanceId)?.lastGood?.binary?.path : undefined
    const underway = executable ? [...this.operations.values()].find((entry) => entry.shared?.executable === pathKey(executable)) : undefined
    if (underway?.shared) {
      const joined: Operation = { started, prompts: 0, urlPrompts: [], cancel: underway.cancel, shared: underway.shared, ...(underway.progress ? { progress: underway.progress } : {}) }
      underway.shared.members.push(joined)
      this.operations.set(started.operationId, joined)
      if (joined.progress) this.emit({ type: 'operation', data: { ...started, phase: 'progress', ...joined.progress } })
      this.emitSnapshots({ kind: 'device' })
      return started
    }
    const cancel = ownerCommand
      ? () => {
          abort.abort()
          return true
        }
      : () => runtime.cancelInstall?.() ?? false
    const operation: Operation = { started, prompts: 0, urlPrompts: [], cancel, ...(executable ? { shared: { executable: pathKey(executable), members: [] } } : {}) }
    operation.shared?.members.push(operation)
    const members = (): Operation[] => operation.shared?.members ?? [operation]
    this.operations.set(started.operationId, operation)
    queueMicrotask(() => {
      void work((progress) => {
        const fraction = progress.fraction ?? (progress.receivedBytes !== undefined && progress.totalBytes ? Math.min(1, progress.receivedBytes / progress.totalBytes) : undefined)
        const shown = { ...progress, ...(fraction !== undefined ? { fraction } : {}) }
        for (const member of members()) {
          member.progress = shown
          this.emit({ type: 'operation', data: { ...member.started, phase: 'progress', ...shown } })
        }
        this.emitSnapshots({ kind: 'device' })
      })
        .then((result) => {
          // The install binds the entry (a registry agent's install record): a new revision.
          if (result?.config && Object.prototype.hasOwnProperty.call(this.instanceMap.list(), instanceId)) {
            const entry = this.instanceMap.list()[instanceId]!
            this.instanceMap.setEntry(instanceId, { ...entry, config: { ...(entry.config ?? {}), ...result.config } })
            this.counters.bumpConfig(instanceId)
          }
          for (const { started: each } of members()) this.emit({ type: 'operation', data: { ...each, phase: 'completed' } })
        })
        .catch((error) => {
          const cancelled = /cancel/i.test(errorText(error))
          for (const { started: each } of members())
            this.emit({ type: 'operation', data: cancelled ? { ...each, phase: 'cancelled' } : { ...each, phase: 'failed', error: { code: 'protocol', message: errorText(error), instanceId: each.instanceId } } })
        })
        .finally(() => {
          const ended = members()
          for (const member of ended) this.operations.delete(member.started.operationId)
          this.deleteRemoved()
          for (const member of ended) void this.probe(member.started.instanceId, true, { handshake: true })
          this.emitSnapshots({ kind: 'device' })
        })
    })
    this.emitSnapshots({ kind: 'device' })
    return started
  }

  /**
   * Updates a CLI Mousse did not install with its owner's command. Every entry running the same
   * executable finishes its running chats first and starts no new process until the command ends.
   * On Windows (a running program cannot be replaced there) each closes the processes holding the
   * executable, and anything else still running from the package's folder is closed when Mousse
   * started or orphaned it; otherwise the update stops before it starts and names what to close.
   * Afterwards the CLI is checked again: an update that left the version as it was failed, whatever
   * the command said (it updated another copy). Rolling back to `target` succeeds only when the CLI then
   * reads that very version.
   */
  private async runOwnerUpdate(record: InstanceRecord, command: string, signal: AbortSignal, onProgress: (message: string) => void, target?: string): Promise<void> {
    const binary = this.probes.get(record.instanceId)?.lastGood?.binary
    const sharing = binary?.path ? this.recordsRunning(binary.path) : [record]
    if (sharing.some((other) => other.active > 0)) {
      onProgress('Waiting for the running chat to finish…')
      while (sharing.some((other) => other.active > 0)) {
        if (signal.aborted) throw new Error('Update cancelled.')
        await new Promise((resolve) => setTimeout(resolve, OWNER_UPDATE_WAIT_POLL_MS).unref?.())
      }
    }
    // Held from here, with no wait in between: a chat that starts now waits for the update to end
    // instead of starting the CLI again. The file can be missing for a moment while the command
    // swaps it: no entry on it looks it up or checks it meanwhile, so none falls back to another
    // copy or shows it gone.
    const replacing = binary?.path ? pathKey(binary.path) : undefined
    if (replacing) this.replacing.add(replacing)
    for (const other of sharing) other.runtime.holdExecutable?.(true)
    try {
      if (process.platform === 'win32') {
        await Promise.all(sharing.map((other) => other.runtime.releaseExecutable?.()))
        const folder = packageFolder(binary?.owner, binary?.path)
        if (folder && binary?.path) await releaseInstallFolder(folder, basename(binary.path), record.driver.label)
      }
      if (signal.aborted) throw new Error('Update cancelled.')
      const updateEnv = binary?.path && binary.owner ? record.driver.updateEnv?.(binary.owner, binary.path) : undefined
      // The latest PATH reading, as the check that found the binary used: the entry's copy can predate it.
      const env = { ...record.env, searchPath: [...this.searchPath, ...(record.env.driverSearchPath ?? [])] }
      await runOwnerUpdate({ command, binary, env, ...(updateEnv ? { updateEnv } : {}), signal, onProgress, label: record.driver.label })
    } finally {
      if (replacing) this.replacing.delete(replacing)
      for (const other of sharing) other.runtime.holdExecutable?.(false)
    }
    // The other entries on this executable show its new version too.
    for (const other of sharing) if (other !== record) void this.probe(other.instanceId, true)
    if (!binary?.version) return
    // A check started before the update would read the old version: it ends first.
    await this.probeState(record.instanceId).probing
    await this.probe(record.instanceId, true)
    const after = this.probes.get(record.instanceId)?.result?.binary?.version
    if (target) {
      if (after !== target)
        throw new Error(after ? `Still ${after} after ${command}. It may have installed another copy of ${record.driver.label}.` : `Mousse could not read the ${record.driver.label} version after ${command}.`)
      return
    }
    if (after && compareVersions(after, binary.version) <= 0)
      // The newest version is read from npm: another owner's package can trail it by hours.
      throw new Error(
        `Still ${binary.version} after ${command}. ${binary.owner && INSTALL_OWNER_LABELS[binary.owner] && binary.owner !== 'standalone' ? `${INSTALL_OWNER_LABELS[binary.owner]} may not offer the new version yet, or it` : 'It'} may have updated another copy of ${record.driver.label}.`
      )
  }

  /** The entries whose last check found the executable at `path` (one copy, several entries). */
  private recordsRunning(path: string): InstanceRecord[] {
    return [...this.records.values()].filter((other) => {
      const found = this.probes.get(other.instanceId)?.lastGood?.binary?.path
      return found !== undefined && pathKey(found) === pathKey(path)
    })
  }

  /** Whether an owner's update is replacing the executable the entry's last check found. */
  private beingReplaced(instanceId: string): boolean {
    const path = this.probes.get(instanceId)?.lastGood?.binary?.path
    return path !== undefined && this.replacing.has(pathKey(path))
  }

  private async removeInstall(instanceId: string, options: { force: boolean }): Promise<RemoveInstallResult> {
    const record = this.record(instanceId, { allowDisabled: true })
    if (!record.runtime.removeInstall) return harnessFail('unsupported', `${this.displayName(record)} has no files Mousse downloaded.`, instanceId)
    if ([...this.operations.values()].some((entry) => entry.started.instanceId === instanceId && entry.started.kind !== 'sign_in'))
      return harnessFail('operation_busy', `${this.displayName(record)} is being installed.`, instanceId)
    let result: RemoveInstallResult
    try {
      result = await record.runtime.removeInstall(options)
    } catch (error) {
      return harnessFail('operation_busy', errorText(error), instanceId)
    }
    if (result.removed) await this.probe(instanceId, true)
    this.changed(instanceId)
    return result
  }

  private async update(instanceId: string): Promise<ProviderOperationStarted> {
    const record = this.record(instanceId, { allowDisabled: true })
    // Where the CLI is and how it was installed are checked again first: the last check can be from
    // before it was removed or replaced by another copy, and an install tool's command for a copy that
    // is gone fails (WinGet: "No installed package found matching input criteria").
    const before = this.probes.get(instanceId)?.lastGood?.binary
    await this.probe(instanceId, true)
    const checked = this.probes.get(instanceId)?.result
    if (before?.path && checked && !checked.timedOut) {
      const label = this.displayName(record)
      const after = checked.install === 'not_installed' ? undefined : checked.binary
      if (!after?.path)
        return harnessFail('unsupported', `${label} is no longer at ${before.path}. Install it again, or choose its executable in Settings, then check again.`, instanceId)
      if (pathKey(after.path) !== pathKey(before.path) || after.owner !== before.owner) {
        const how = after.owner && INSTALL_OWNER_LABELS[after.owner] ? `, installed with ${INSTALL_OWNER_LABELS[after.owner]}` : ''
        return harnessFail('unsupported', `${label} is now at ${after.path}${how}. Its card shows that copy now: update again if it still needs it.`, instanceId)
      }
    }
    const update = this.updateFor(record)
    if (update?.kind === 'one_click') return this.install(instanceId, 'update')
    if (update?.kind === 'notice')
      return harnessFail(
        'unsupported',
        update.owner
          ? `Mousse has no update command for a copy installed with ${INSTALL_OWNER_LABELS[update.owner] ?? update.owner}. Update it there to version ${update.latestVersion}.`
          : `Mousse cannot tell how this CLI was installed, so it cannot update it. Version ${update.latestVersion} is available.`,
        instanceId
      )
    if (update?.kind === 'advisory' && update.manual)
      return harnessFail('unsupported', `Updating needs administrator rights. Run this in a terminal: ${update.command}`, instanceId)
    // Not Mousse's install: its owner's own update command, the one the editor shows to copy.
    if (update?.kind === 'advisory') return this.install(instanceId, 'update', update.command)
    return harnessFail('unsupported', 'No update is available.', instanceId)
  }

  /**
   * Roll back to the version the snapshot offers. Mousse's own install restores the files it kept, in place, with no
   * download: running chats keep the files they started from. A copy the user installed runs its owner's command for
   * that version, like an owner's update: running chats finish first, the executable is held, and the CLI is checked
   * again for that version. A command that needs administrator rights, or none, is refused with the steps.
   */
  private async rollback(instanceId: string, version: string): Promise<ProviderOperationStarted> {
    const record = this.record(instanceId, { allowDisabled: true })
    const offer = this.rollbackFor(record)
    if (!offer || offer.version !== version) return harnessFail('unsupported', `Version ${version} is not the one to roll back to.`, instanceId)
    if (offer.kept) return this.install(instanceId, 'rollback')
    if (!offer.command) return harnessFail('unsupported', `Mousse has no command to install ${version} of this copy. Install it the way you installed ${record.driver.label}.`, instanceId)
    if (offer.manual) return harnessFail('unsupported', `Rolling back needs administrator rights. Run this in a terminal: ${offer.command}`, instanceId)
    return this.install(instanceId, 'rollback', offer.command, version)
  }

  private async signIn(instanceId: string, method?: string, options: { remote?: boolean } = {}): Promise<ProviderOperationStarted> {
    const record = this.record(instanceId, { allowDisabled: true })
    const runtime = record.runtime
    // A retired entry offers no sign-in: its one step is Move.
    this.refuseRetired(record)
    // Signed out in Mousse on the user's own sign-in (their CLI's home): reconnecting only clears the
    // flag. No sign-in runs; when the agent itself is signed out, the card shows its command.
    const reconnecting = this.isSignedOut(record) && !this.ownsSignIn(record)
    if (!reconnecting && !runtime.signIn) return harnessFail('unsupported', 'This provider has no sign-in.', instanceId)
    if ([...this.operations.values()].some((entry) => entry.started.instanceId === instanceId && entry.started.kind === 'sign_in'))
      return harnessFail('operation_busy', 'A sign-in is already running for this provider.', instanceId)
    const started: ProviderOperationStarted = { operationId: randomUUID(), instanceId, kind: 'sign_in', ...(options.remote ? { remoteSignIn: true as const } : {}) }
    if (reconnecting) {
      let failure: unknown
      try {
        await this.reconnect(record)
      } catch (error) {
        failure = error
      }
      // Reported after the caller has the operation id, like any sign-in.
      queueMicrotask(() => {
        this.emit({ type: 'operation', data: failure ? { ...started, phase: 'failed', error: { code: 'protocol', message: errorText(failure), instanceId } } : { ...started, phase: 'completed' } })
        void this.probe(instanceId, true, { refreshModels: !failure })
      })
      return started
    }
    const modelsBefore = runtime.modelsRefreshedAt?.()
    const listingInProgress = this.modelRefreshes.has(instanceId)
    let refreshModels = false
    const session = new LoginSessionImpl(started.operationId, { remote: options.remote === true })
    const operation: Operation = {
      started,
      session,
      prompts: 0,
      urlPrompts: [],
      cancel: () => {
        session.abort.abort()
        return true
      }
    }
    this.operations.set(started.operationId, operation)
    session.on('event', (event: ProviderLoginEvent) => this.forwardLoginEvent(operation, event))
    queueMicrotask(() => {
      void runtime.signIn!(session, this.cwd(), method)
        .then((result) => {
          if (session.abort.signal.aborted) this.emit({ type: 'operation', data: { ...started, phase: 'cancelled' } })
          else if (result.success) {
            // A sign-in Mousse owns clears a sign-out only once it succeeded.
            // Through the record serving the instance now: a config change during the sign-in (a
            // new home, an executable path) built another runtime, whose mirror is the live one.
            const current = this.recordOrUndefined(instanceId) ?? record
            if (this.isSignedOut(current)) {
              const failure = this.setSignedOut(current, false)
              if (failure) console.warn('[harness] could not mirror a sign-in to the settings file', { instanceId, error: errorText(failure) })
            }
            // A completed sign-in may be another account: sessions made before it are not resumed.
            this.counters.bumpAccount(instanceId)
            // Its verification (a `session/new`) may have listed the account's models and modes.
            this.captureFacts(record)
            // Some sign-ins already listed their models, including Pi's guided OAuth and key flows.
            const modelsAfter = current.runtime.modelsRefreshedAt?.()
            refreshModels = (record.driver.kind !== 'pi' || method === 'ambient') &&
              (listingInProgress || modelsAfter === undefined || modelsAfter === modelsBefore)
            this.emit({ type: 'operation', data: { ...started, phase: 'completed', ...(result.warning ? { warning: result.warning } : {}) } })
          }
          else this.emit({ type: 'operation', data: { ...started, phase: 'failed', error: { code: 'signed_out', message: result.error ?? 'Sign-in failed.', instanceId } } })
        })
        .catch((error) => this.emit({ type: 'operation', data: { ...started, phase: 'failed', error: { code: 'protocol', message: errorText(error), instanceId } } }))
        .finally(() => {
          this.operations.delete(started.operationId)
          this.deleteRemoved()
          // A check already running read the credentials from before the sign-in: wait for it, then
          // check again, so the entry does not read signed out until the check's lifetime ends.
          void (async () => {
            await this.probes.get(instanceId)?.probing
            await this.probe(instanceId, true, { refreshModels })
          })().catch(() => undefined)
          this.emitSnapshots({ kind: 'device' })
        })
    })
    return started
  }

  private forwardLoginEvent(operation: Operation, event: ProviderLoginEvent): void {
    const { started } = operation
    const promptId = () => `${started.operationId}:${++operation.prompts}`
    let prompt: SignInPrompt | undefined
    switch (event.type) {
      case 'auth_url':
        prompt = {
          promptId: promptId(),
          type: 'auth_url',
          url: event.url,
          ...(event.instructions ? { instructions: event.instructions } : {}),
          usesCallbackServer: event.usesCallbackServer,
          ...(operation.manualCode ? { acceptsRedirectPaste: true } : {})
        }
        operation.urlPrompts.push(prompt.promptId)
        operation.lastUrl = prompt
        break
      case 'device_code':
        prompt = { promptId: promptId(), type: 'device_code', userCode: event.userCode, verificationUri: event.verificationUri, ...(event.expiresInSeconds ? { expiresInSeconds: event.expiresInSeconds } : {}) }
        break
      case 'prompt':
        prompt = { promptId: promptId(), type: 'input', secret: event.promptType === 'secret', message: event.message, ...(event.placeholder ? { placeholder: event.placeholder } : {}) }
        operation.prompt = { promptId: prompt.promptId, kind: 'prompt' }
        break
      case 'manual_code':
        // A paste field after the browser link (pi-ai's OpenRouter): the link is shown again with the
        // field under it, so "Open again" and "Copy link" stay. Answered as a redirect from that prompt.
        if (operation.lastUrl) {
          prompt = { ...operation.lastUrl, promptId: promptId(), acceptsRedirectPaste: true, pasteMessage: event.message }
          operation.urlPrompts.push(prompt.promptId)
          operation.manualCode = prompt.promptId
          operation.lastUrl = prompt
          break
        }
        prompt = { promptId: promptId(), type: 'input', secret: false, message: event.message }
        operation.manualCode = prompt.promptId
        break
      case 'select':
        prompt = { promptId: promptId(), type: 'select', message: event.message, options: event.options.map((option) => ({ id: option.id, label: option.label, ...(option.description ? { description: option.description } : {}) })) }
        operation.prompt = { promptId: prompt.promptId, kind: 'select' }
        break
      case 'progress':
        this.emit({ type: 'operation', data: { ...started, phase: 'progress', message: event.message } })
        return
      default:
        return
    }
    this.emit({ type: 'operation', data: { ...started, phase: 'prompt', prompt } })
  }

  /** Whether a call from here (or, with `remote`, from another computer) may answer or cancel `operation`. */
  private answersFrom(operation: Operation, options: { remote?: boolean } = {}): boolean {
    return operation.started.kind !== 'sign_in' || (operation.started.remoteSignIn === true) === (options.remote === true)
  }

  private respondSignIn(operationId: string, response: SignInResponse, options: { remote?: boolean } = {}): boolean {
    const operation = this.operations.get(operationId)
    const session = operation?.session
    if (!operation || !session || !this.answersFrom(operation, options)) return false
    if (response.kind === 'cancel') {
      session.respond({ sessionId: operationId, kind: 'cancel' })
      return true
    }
    const value = response.value !== undefined ? { value: response.value } : {}
    // The pasted redirect URL or code: from its own prompt or from a browser-link prompt.
    if (response.kind === 'redirect_url' || (response.promptId !== undefined && response.promptId === operation.manualCode)) {
      const target = operation.manualCode
      if (!target || (response.promptId && response.promptId !== target && !operation.urlPrompts.includes(response.promptId))) return false
      operation.manualCode = undefined
      session.respond({ sessionId: operationId, kind: 'manual_code', ...value })
      return true
    }
    const waiting = operation.prompt
    if (!waiting || (response.promptId && response.promptId !== waiting.promptId)) return false
    operation.prompt = undefined
    session.respond({ sessionId: operationId, kind: response.kind === 'select' ? 'select' : waiting.kind, ...value })
    return true
  }

  // -- Events -----------------------------------------------------------------------------------

  private changed(instanceId: string): void {
    void instanceId
    this.emitSnapshots({ kind: 'device' })
  }

  private emitSnapshots(scope: ProviderScope): void {
    if (!this.listeners.size || this.stopped) return
    const snapshots = Object.keys(this.instanceMap.list()).flatMap((instanceId) => {
      try {
        return [this.snapshot(instanceId, scope)]
      } catch {
        return []
      }
    })
    this.emit({ type: 'snapshots', data: { scope, snapshots } })
  }

  private emit(event: HarnessGatewayEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (error) {
        console.warn('[harness] listener failed', errorText(error))
      }
    }
  }

  private cwd(): string {
    return this.options.cwd?.() ?? this.options.profileHome
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private stopRuntime(record: InstanceRecord): Promise<void> | undefined {
    const existing = this.runtimeStops.get(record)
    if (existing) return existing.promise
    let stopping: void | Promise<void>
    try {
      stopping = record.runtime.stop()
    } catch (error) {
      stopping = Promise.reject(error)
    }
    if (!stopping) return undefined
    // Keep failures from earlier runtime retirements available for profile shutdown.
    const stop: { promise: Promise<void>; failed?: true } = { promise: stopping }
    this.runtimeStops.set(record, stop)
    void stopping.then(
      () => this.runtimeStops.delete(record),
      (error: unknown) => {
        stop.failed = true
        console.warn('[harness] runtime stop failed', { instanceId: record.instanceId, error: errorText(error) })
      }
    )
    return stopping
  }

  stop(): Promise<void> {
    if (this.shutdown) return this.shutdown
    const retry = this.stopped
    this.stopped = true
    if (this.modelSchedule) {
      clearInterval(this.modelSchedule.interval)
      clearInterval(this.modelSchedule.latest)
      clearTimeout(this.modelSchedule.startup)
      this.modelSchedule = undefined
    }
    for (const operation of this.operations.values()) operation.cancel()
    this.operations.clear()
    const records = new Set([...this.records.values(), ...this.retired])
    if (retry) {
      for (const [record, stop] of this.runtimeStops) {
        if (!stop.failed) continue
        this.runtimeStops.delete(record)
        records.add(record)
      }
    }
    for (const record of records) void this.stopRuntime(record)
    this.records.clear()
    this.retired.clear()
    this.listeners.clear()
    const stops = [...[...this.runtimeStops.values()].map((stop) => stop.promise), ...[...this.stopBarriers.values()].flatMap((set) => [...set])]
    this.shutdown = Promise.allSettled(stops).then((results) => {
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failures.length) throw new AggregateError(failures.map((failure) => failure.reason), 'Provider runtimes could not be stopped')
    })
    void this.shutdown.catch(() => { this.shutdown = undefined })
    return this.shutdown
  }
}

/** The driver keeps every instance in a Mousse-owned home (for some configs, e.g. Pi's RPC engine). */
function alwaysPrivate(driver: HarnessDriver, config: InstanceConfig): boolean {
  return typeof driver.alwaysPrivateHome === 'function' ? driver.alwaysPrivateHome(config) : driver.alwaysPrivateHome === true
}

/** The environment an entry's processes start with: its own home's, else the user's with the entry's variables. */
function launchEnvOf(driver: HarnessDriverKind, env: InstanceEnv, config: InstanceConfig): NodeJS.ProcessEnv {
  return env.home ? ownedLaunchEnv(driver, env, config.env) : { ...env.env, ...(config.env ?? {}) }
}

/** Driver, revision and home: a change in any builds a new runtime (and a new epoch). */
function recordKey(driver: HarnessDriver, revision: number, config: InstanceConfig): string {
  return `${driver.kind}|${revision}|${config.home}`
}

/**
 * Caps frozen by a binding made on the deleted in-process Pi loop (PR 4 unit 4h): its own keys and
 * values (`definitionLimits`, a `measured` gauge, `native` history), never declared by a runtime now.
 */
export function loopCaps(caps: HarnessCaps): boolean {
  const stored = caps as unknown as Record<string, unknown>
  return stored.definitionLimits === 'in_loop' || stored.contextUsage === 'measured' || stored.historyInjection === 'native'
}

function setOrDelete(target: Record<string, unknown>, key: string, value: unknown): void {
  if (value === undefined) delete target[key]
  else target[key] = value
}

/** The gateway of a profile (or of a test) over its instance map and drivers. */
export function createHarnessGateway(options: HarnessGatewayOptions): Harness {
  return new Harness(options)
}
