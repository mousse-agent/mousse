import {
  type ClaudeSubscriptionChatInput,
  type ClaudeSubscriptionProviderService
} from '../../vendors/claude/ClaudeSubscriptionProviderService'
import type { ClaudeIntegrationSource, ClaudeTurnIntegrations } from '../../vendors/claude/integrations'
import type { ClaudeSubscriptionMetrics } from '../../vendors/claude/metrics'
import type { ProviderRef } from '../../../run/types'
import type {
  AdapterHost,
  ModelInfo,
  ProviderAdapter,
  ProviderCapabilities,
  TurnControl,
  TurnInput,
  TurnResult,
  TurnSink
} from '../../adapter'
import { createRuntimeToolMapper, promptStreams } from '../../../run/transcript/promptRuntime'
import { AppError } from '../../../../shared/errors'
import { claudeCommands, type ClaudeCommands, type ClaudeLockedTurn } from '../../claude/locked'
import { systemTempDirs } from '../../../bots/grants/compile'
import { retryContextOverflowOnce } from '../../../run/transcript/retryContextOverflow'
import type { BotAuthority } from '../../../../shared/bots/personal/authority'
import { botSandboxRefusal, type BotSandboxUnavailable } from '../../../../shared/bots/personal/sandbox'
import { wallMessage } from '../../../../shared/bots/personal/walls'
import { CLAUDE_NO_SANDBOX_EVIDENCE, CLAUDE_SANDBOX_PROVIDER, claudeSandboxStartFailure } from '../../../bots/sandbox/claudeSupport'
import { sharedBotConnectProxy } from '../../../bots/sandbox/connectProxy'

/**
 * A locked instance (PR 6 §3): it runs bot turns only, each under the locked profile. `admit` is read
 * as each turn starts: refused under an organisation's policy or without gate-and-ledger evidence for
 * the CLI version in use; otherwise whether Claude Code's sandbox has evidence for this version on this platform
 * (`sandboxEvidence`), without which a held turn's commands are unavailable. `onProcess` gets each Claude Code process.
 */
export interface ClaudeLockedProfile {
  admit(): Promise<{ ok: true; sandboxEvidence: boolean } | { ok: false; reason: string }>
  /** An organisation policy arrived while the turn runs (`ClaudeLockedTurn.policyAppeared`). */
  policyAppeared?(): boolean
  onProcess?(pid: number, threadId: string): void
}

/** The slice of the provider service a turn drives. */
export type ClaudeSubscriptionClient = Pick<
  ClaudeSubscriptionProviderService,
  'chat' | 'commitConversation' | 'standaloneWorkspace' | 'configured'
> & Partial<Pick<ClaudeSubscriptionProviderService, 'commitInterrupted' | 'commitFailed' | 'stopThread' | 'stopThreadAndWait' | 'stopThreadHelpers' | 'stopBackgroundTask' | 'forkConversation' | 'hasLiveProcess' | 'releaseBotProcess' | 'releaseStandaloneWorkspace'>>

export const CLAUDE_SUBSCRIPTION_CAPABILITIES: ProviderCapabilities = Object.freeze({
  steer: 'interrupt_restart',
  // A tool call streams its `tool_use` block before it runs: a person's steer waits from there to its result.
  steerBoundary: 'announce',
  // Every call is known before it runs: no window after a result.
  steerSettleMs: null,
  interrupt: true,
  // An undo or an edit cuts Claude's session at the next turn (issue #360), not as part of the undo.
  rollback: 'none',
  fork: 'native',
  events: 'rich',
  containment: 'weak',
  historyInjection: 'prompt',
  mcp: true,
  childPolicy: 'enforced'
})

/**
 * Claude Code through the official Agent SDK on the user's subscription (SPEC §13.4). Claude runs
 * its own loop and tools (weak containment) and keeps its own session, resumed while the history
 * fingerprint matches, and resumed cut after an earlier turn when an undo or an edit returned the
 * history to what that turn left; prior turns otherwise go in as a prompt preamble. The service keeps one live
 * Claude process per thread, so the background agents and shells it started outlive a turn (see
 * `liveSession.ts`). Steers are drained by the service's poller and pushed into the live process as
 * an immediate message; a thread that has no live process (the cap on processes) interrupts and
 * resumes the session instead.
 *
 * The service is read through `service()` on every turn: the profile installs it after the
 * orchestrator (and its adapter registry) is built.
 */
export class ClaudeSubscriptionAdapter implements ProviderAdapter {
  readonly driver = 'claude' as const
  readonly capabilities = CLAUDE_SUBSCRIPTION_CAPABILITIES

  constructor(
    private readonly service: () => ClaudeSubscriptionClient | null,
    /** The user's Mousse MCP servers and skills; read per turn, like the service. */
    private readonly integrations: () => ClaudeIntegrationSource | null = () => null,
    /** Set for a locked instance, which runs bot turns only. */
    private readonly locked?: ClaudeLockedProfile,
    /** Mousse's proxy for a held turn's commands with the network open (`sharedBotConnectProxy`). */
    private readonly sandboxProxy: () => Promise<{ port: number }> = () => sharedBotConnectProxy(),
    /** The user's choice to keep this entry's prompt cache for an hour; undefined: the automatic default. */
    private readonly promptCacheChoice: () => boolean | undefined = () => undefined
  ) {}

  /**
   * How a bot turn's Bash runs (`claudeCommands`), from its sandbox policy alone (`authority.sandbox.policy`): open,
   * held, or unavailable. A held turn whose sandbox can't be given here (a locked entry with no sandbox evidence for
   * its Claude Code, Mousse's proxy not starting for an open network) is unavailable, and the engine is told
   * (`startFailed`: the owner's card). A turn without "Run commands" starts nothing for them.
   */
  private async commandsOf(bot: BotAuthority, sandboxEvidence: boolean): Promise<ClaudeCommands> {
    const { policy, computer } = bot.sandbox
    if (policy.kind !== 'held') return claudeCommands(policy, computer)!
    if (!bot.tools.has('shell')) return { kind: 'unavailable', refusal: wallMessage({ kind: 'tool', tool: 'Bash' }) }
    const failed = (unavailable: BotSandboxUnavailable): ClaudeCommands => {
      bot.sandbox.startFailed?.(unavailable)
      return { kind: 'unavailable', refusal: botSandboxRefusal(unavailable, computer) }
    }
    if (!sandboxEvidence) return failed({ reason: 'start_failed', provider: CLAUDE_SANDBOX_PROVIDER, repair: 'none', detail: CLAUDE_NO_SANDBOX_EVIDENCE })
    // The sandbox is built over the bot's folders: a bot with none has nothing for its commands to run in.
    if (!bot.workspace) return { kind: 'unavailable', refusal: wallMessage({ kind: 'policy_unenforceable', tool: 'Bash', missing: ['containment'] }) }
    if (policy.network.kind === 'blocked') return claudeCommands(policy, computer)!
    try {
      return claudeCommands(policy, computer, (await this.sandboxProxy()).port)!
    } catch (error) {
      return failed({ reason: 'start_failed', provider: CLAUDE_SANDBOX_PROVIDER, repair: 'none', detail: `Mousse's network proxy for sandboxed commands did not start: ${error instanceof Error ? error.message : String(error)}` })
    }
  }

  /**
   * A bot turn's profile. On the owner's own entry it runs with their sign-in and environment, every
   * call through the grant gate, in the bot's files folder (`ownerEntry`). A locked instance runs
   * nothing but bots, each under the locked profile: anything else is refused before it starts.
   */
  private async lockedTurn(input: TurnInput, host: AdapterHost, service: ClaudeSubscriptionClient): Promise<ClaudeLockedTurn | undefined> {
    const refuse = (message: string) => new AppError({ code: 'policy_unenforceable', message, errorInfo: { category: 'unavailable', retryable: false } })
    if (!this.locked) {
      const bot = host.bot
      if (!bot) return undefined
      return {
        authority: bot,
        ...(host.tools.resolveAppCall ? { resolveAppCall: host.tools.resolveAppCall } : {}),
        ownerEntry: true,
        ...(host.tools.toolLedger ? { ledger: host.tools.toolLedger } : {}),
        // The bot's files folder: what Claude Code would touch without asking stays the bot's own.
        cwd: bot.workspace?.files ?? bot.workspace?.scratch ?? service.standaloneWorkspace(input.threadId),
        commands: await this.commandsOf(bot, true),
        temps: systemTempDirs(),
        systemPrompt: host.bridge?.sessionInstructions ?? ''
      }
    }
    const bot = host.bot
    if (!bot) throw refuse('This Claude Code runtime is locked for bots, so it runs only bot turns.')
    const admitted = await this.locked.admit()
    if (!admitted.ok) throw refuse(admitted.reason)
    const onProcess = this.locked.onProcess
    const policyAppeared = this.locked.policyAppeared?.bind(this.locked)
    return {
      authority: bot,
      ...(host.tools.resolveAppCall ? { resolveAppCall: host.tools.resolveAppCall } : {}),
      ...(host.tools.toolLedger ? { ledger: host.tools.toolLedger } : {}),
      // Never a root and never the thread's project folder: the activation's scratch folder, or, for
      // a bot with no folder at all, an empty folder of Mousse's own.
      cwd: bot.workspace?.scratch ?? service.standaloneWorkspace(input.threadId),
      // Never open unless the owner turned the sandbox off; held only with evidence for this Claude Code here.
      commands: await this.commandsOf(bot, admitted.sandboxEvidence),
      temps: systemTempDirs(),
      systemPrompt: host.bridge?.sessionInstructions ?? '',
      ...(onProcess ? { onProcess: (pid: number) => onProcess(pid, input.threadId) } : {}),
      ...(policyAppeared ? { policyAppeared } : {})
    }
  }

  /** Claude reports its context window and prompt usage after each turn. */
  describe(_model: string): ModelInfo {
    return { contextUsage: 'reported' }
  }

  configured(): boolean {
    return this.service()?.configured() ?? false
  }

  /** A locked runtime runs bot turns in their own folders, never in a thread's. */
  standaloneWorkspace(threadId: string): string | undefined {
    return this.locked ? undefined : this.service()?.standaloneWorkspace(threadId)
  }

  /** Also on a locked runtime: a folder it never made is no folder to remove. */
  async releaseStandaloneWorkspace(threadId: string): Promise<void> {
    await this.service()?.releaseStandaloneWorkspace?.(threadId)
  }

  async startTurn(
    input: TurnInput,
    sink: TurnSink,
    ctl: TurnControl,
    host: AdapterHost
  ): Promise<TurnResult> {
    const service = this.service()
    if (!service) throw new Error(`${input.llmProvider} requires a project workspace`)
    const startedAt = Date.now()
    // Once the turn succeeded the ref names Claude's session and the turn's prompt: a fork cuts there.
    let providerRef: ProviderRef = { provider: input.llmProvider, instanceId: input.instanceId, model: input.model }
    sink.providerRef(providerRef)
    const locked = await this.lockedTurn(input, host, service)
    const cwd = locked ? locked.cwd : input.cwd ?? service.standaloneWorkspace(input.threadId)
    // A turn that continues a failed one goes on in the live process that failure left, at the history the turn carries
    // now: nothing is compacted in between, so it matches the boundary that process holds.
    let history = input.continuesFailedRequest
      ? input.nativeHistory
      : host.context.prepareNativeContext(input.llmProvider, input.model)?.nativeHistory ?? input.nativeHistory
    const streams = promptStreams(sink)
    // One per turn: it follows each call by its id, so a computer use call's row stays held on every event.
    const toolRows = createRuntimeToolMapper({ aborted: () => input.signal.aborted })
    // Resolved once per turn so a retry after context overflow runs with the same servers and skills.
    let integrations: ClaudeTurnIntegrations | undefined
    try {
      // A locked turn takes none of the user's MCP servers or skills.
      integrations = locked ? undefined : await this.integrations()?.resolve(input.cwd ?? undefined, host.bridge?.skillsSnapshot)
    } catch (error) {
      // The user's integrations are optional; a broken registry cannot block the turn.
      console.warn(`[claude-subscription] integrations unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
    for (const warning of integrations?.warnings ?? []) console.warn(`[claude-subscription] ${warning}`)
    let metrics: ClaudeSubscriptionMetrics | undefined
    // Output, an accepted steer or a tool makes a replay after context overflow unsafe.
    let progressed = false
    let toolStarted = false
    // The turn ended at Send now's cut (`onSendNowCut`): with no text, it has no reply to show.
    let sendNowCut = false
    // A steer cut the turn and the model wrote nothing after it (`onSteerUnanswered`).
    let steerUnanswered = false
    const progress = (): void => {
      progressed = true
      sink.progress()
      ctl.heartbeat()
    }
    const chatInput = (): ClaudeSubscriptionChatInput => ({
      onSendNowCut: () => {
        sendNowCut = true
      },
      onSteerUnanswered: () => {
        steerUnanswered = true
      },
      // A bot turn asks about every call, whatever the thread's or the entry's default.
      permissionMode: locked ? 'ask' : input.permissionMode,
      child: input.child,
      continuation: input.continuation,
      continuationId: input.continuationId,
      threadId: input.threadId,
      instanceId: input.instanceId,
      ...(host.tools.secretMasker ? { secretMasker: host.tools.secretMasker } : {}),
      cwd,
      model: input.model,
      prompt: input.prompt,
      images: input.images,
      signal: input.signal,
      turnPreamble: host.bridge?.turnPreamble || undefined,
      history,
      ...(input.historyHandedOver ? { historyHandedOver: true } : {}),
      ...(input.handoffUnplanned ? { handoffUnplanned: true } : {}),
      onSession: ({ sessionId, promptId }) => {
        providerRef = { ...providerRef, sessionId, ...(promptId ? { nativeTurnId: promptId } : {}) }
        sink.providerRef(providerRef)
      },
      // SPEC §15.2: the Mousse MCP server over HTTP with this turn's bearer; Mousse's hook stamps each
      // Mousse call with the turn's token (`per_call` turn binding).
      mcp: host.bridge?.mcp ?? null,
      mcpTurnToken: host.bridge?.mcp ? host.bridge.turnToken : undefined,
      autoCompactTokens: host.context.compactionTokens,
      promptCacheHour: this.promptCacheChoice(),
      // Claude Code loads the project's instruction files itself, as in a terminal (CLAUDE.md, and
      // AGENTS.md as its own settings decide), so Mousse appends only its own session instructions.
      // A locked turn's instructions replace Claude Code's own system prompt instead (`locked`).
      systemPromptAppend: locked ? undefined : host.bridge?.sessionInstructions || undefined,
      ...(locked ? { locked } : {}),
      ...(host.bridge?.permission?.approvals === 'never' ? { approvals: 'never' as const } : {}),
      integrations,
      drainSteer: () => ctl.drainSteer(),
      drainSteerEntry: ctl.drainSteerEntry ? (opts) => ctl.drainSteerEntry!(opts) : undefined,
      ...(host.prepareImages ? { prepareImages: host.prepareImages } : {}),
      // The hold: nothing is drained while a foreground tool is announced or running (docs/design/steer-and-interruptions.md §2.4).
      ...(ctl.peekSteer ? { peekSteer: () => ctl.peekSteer!() } : {}),
      ...(ctl.mayCut ? { mayCut: (token: string) => ctl.mayCut!(token) } : {}),
      onToolAwaiting: (callId, waiting) => sink.toolAwaiting?.(callId, waiting),
      returnSteer: (text, token) => ctl.returnSteer?.(text, token),
      steerTaken: (token) => ctl.steerTaken?.(token),
      onSteer: (text, token) => {
        progress()
        // The reply goes on below the steered message: what it wrote before keeps its row, above it.
        streams.thinking.break()
        streams.text.break()
        sink.steerAccepted(text, token)
      },
      onText: (text) => {
        progress()
        // The reply began: the thought before it is done, and one that resumes after it is a new row. Only
        // visible text does that: a whitespace-only part leaves the thought open.
        if (streams.text.hasContentDelta(text)) streams.thinking.break()
        streams.text.update(text)
      },
      onThinking: (text) => {
        progress()
        // A thought after text keeps the text above it, as a tool call does.
        if (streams.thinking.hasContentDelta(text)) streams.text.break()
        streams.thinking.update(text)
      },
      onTextSeparator: (atOffset, sep) => streams.text.markSyntheticSeparator(atOffset, sep),
      onThinkingSeparator: (atOffset, sep) => streams.thinking.markSyntheticSeparator(atOffset, sep),
      onStatus: (status) => {
        ctl.heartbeat()
        sink.status?.(status)
      },
      onRetry: ({ attempt, ...detail }) => {
        ctl.heartbeat()
        sink.retry(attempt, detail)
      },
      // A bot's turn hears of a compaction inside it: its memory pack and job's brief go in again after it.
      ...(host.bot ? {
        onCompaction: (phase: 'start' | 'complete') => {
          ctl.heartbeat()
          sink.compaction(phase)
        }
      } : {}),
      onTool: (event) => {
        progress()
        // A thought or a note that came before this call keeps its own row, above it; the next one starts below.
        if (event.phase === 'start' && !event.parentCallId) {
          streams.thinking.break()
          streams.text.break()
        }
        toolStarted = true
        sink.tool(toolRows(event))
      },
      onMetrics: (report) => {
        metrics = report
        sink.providerMetrics({
          realModelName: report.realModelName,
          totalResponseTimeMs: report.totalResponseTimeMs,
          totalTokensUsed: report.totalTokensUsed,
          tokensPerSecond: report.tokensPerSecond,
          usage: report.usage ?? undefined,
          context: report.context,
          ...(report.promptCache ? { promptCache: report.promptCache } : {}),
          ...(report.quota?.length ? { quota: report.quota } : {}),
          ...(report.resumeLost ? { resumeLost: true } : {})
        })
        if (report.usage) {
          // What Claude Code says the turn cost (its `total_cost_usd`, less what an earlier turn of the session had).
          const cost = report.usage.cost?.total
          sink.usage({
            input: report.usage.input,
            output: report.usage.output,
            cacheRead: report.usage.cacheRead,
            cacheWrite: report.usage.cacheWrite,
            ...(typeof cost === 'number' && Number.isFinite(cost) && cost > 0 ? { costUsd: cost } : {}),
            ...(report.requests !== undefined ? { requests: report.requests } : {})
          })
        }
      },
      onLineEdits: (lines) => sink.lineEdits(lines)
    })
    const run = (): Promise<string> => retryContextOverflowOnce(
      () => service.chat(chatInput()),
      () => {
        const recovered = host.context.recoverOverflow()
        if (!recovered) return false
        history = recovered.nativeHistory
        return true
      },
      () => !progressed && !toolStarted && !input.signal.aborted
    )
    let text: string
    try {
      text = await run().catch((error: unknown) => {
        // A held turn whose Claude Code would not start for its sandbox (`failIfUnavailable`): not a failure of the
        // turn. The engine is told (the owner's card; work waits after this turn), and the turn starts again once, its
        // commands unavailable: Bash is not offered, and the gate refuses any command with what to tell the owner.
        const failed = locked?.commands.kind === 'held' && host.bot && !progressed && !toolStarted && !input.signal.aborted
          ? claudeSandboxStartFailure(error instanceof Error ? error.message : String(error))
          : undefined
        if (!failed || !locked || !host.bot) throw error
        host.bot.sandbox.startFailed?.(failed)
        locked.commands = { kind: 'unavailable', refusal: botSandboxRefusal(failed, host.bot.sandbox.computer) }
        return run()
      })
    } catch (error) {

      // A stopped turn keeps its native session: the next turn resumes it (the stopped request is in it).
      if (host.context.nativeHistoryNow) {
        const history = host.context.nativeHistoryNow()
        if (input.signal.aborted) service.commitInterrupted?.(input.threadId, history)
        // A turn that failed leaves the same boundary: the next request continues the live process from it, and so does
        // a turn that continues this one (`continuesFailedRequest`).
        else if (service.commitFailed?.(input.threadId, history)) sink.sessionKept?.()
      }
      throw error
    }
    streams.thinking.complete()
    service.commitConversation(input.threadId, host.context.nativeHistoryAfterTurn(text))
    streams.text.complete(text)
    const contextKey = `${input.llmProvider}:${input.model}`
    return {
      text,
      aborted: input.signal.aborted,
      modelName: metrics?.realModelName ?? input.model,
      totalResponseTimeMs: metrics?.totalResponseTimeMs ?? Date.now() - startedAt,
      totalTokensUsed: metrics?.totalTokensUsed,
      tokensPerSecond: metrics?.tokensPerSecond,
      usage: {
        input: metrics?.usage?.input ?? 0,
        output: metrics?.usage?.output ?? 0,
        cacheRead: metrics?.usage?.cacheRead ?? 0,
        cacheWrite: metrics?.usage?.cacheWrite ?? 0
      },
      contextSignature: contextKey,
      contextModelKey: contextKey,
      nativeMessages: [],
      providerRef,
      ...(sendNowCut ? { noReply: true } : {}),
      ...(steerUnanswered ? { steerUnanswered: true } : {})
    }
  }

  /**
   * An aborted turn (`TurnInput.signal`) interrupts Claude and leaves its process open, which is what
   * question preemption and a run timeout want. Stop is `stopThread`.
   */
  async interrupt(_ref: ProviderRef): Promise<'interrupted' | 'not_active'> {
    return 'not_active'
  }

  /** Stop: interrupts the turn and closes the thread's Claude process, which ends its background agents and shells. */
  async stopThread(threadId: string): Promise<'stopped' | 'not_active'> {
    return this.service()?.stopThread?.(threadId) ?? 'not_active'
  }

  /** Stops one of the thread's background tasks by Claude's task id (`stop_task`); the process and its other work go on. */
  async stopBackgroundTask(threadId: string, taskId: string): Promise<'stopped' | 'not_active'> {
    return (await this.service()?.stopBackgroundTask?.(threadId, taskId)) ?? 'not_active'
  }

  async stopThreadAndWait(threadId: string): Promise<'stopped' | 'not_active'> {
    const service = this.service()
    return service?.stopThreadAndWait?.(threadId) ?? this.stopThread(threadId)
  }

  async stopNativeHelpers(threadId: string, tasks: ReadonlyArray<{ callId: string; taskId?: string }>): Promise<void> {
    await this.service()?.stopThreadHelpers?.(threadId, tasks)
  }

  hasLiveProcess(threadId: string): boolean {
    return this.service()?.hasLiveProcess?.(threadId) ?? false
  }

  releaseBotProcess(threadId: string): boolean {
    return this.service()?.releaseBotProcess?.(threadId) ?? false
  }

  /**
   * Native fork (SPEC §16.2, issue #360): Claude's session cut after the turn `ref` names (its prompt,
   * `nativeTurnId`; Mousse's run ordinals do not count Claude's turns), bound to the fork's thread,
   * whose first turn makes the branch. Null (a portable `full_summary` handoff) without a target, on a
   * locked instance, for a turn Claude started itself or one recorded before, or when the service
   * cannot read the cut.
   */
  async forkSession(ref: ProviderRef, _atTurnOrdinal: number, target?: { threadId: string }): Promise<ProviderRef | null> {
    if (!target || this.locked || !ref.sessionId || !ref.nativeTurnId) return null
    const sessionId = this.service()?.forkConversation?.({ prompt: ref.nativeTurnId, instanceId: ref.instanceId }, target.threadId)
    return sessionId ? { provider: ref.provider, ...(ref.instanceId ? { instanceId: ref.instanceId } : {}), ...(ref.model ? { model: ref.model } : {}), sessionId } : null
  }
}
