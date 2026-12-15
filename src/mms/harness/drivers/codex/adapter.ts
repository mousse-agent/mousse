import { AppError } from '../../../../shared/errors'
import { harnessAppError, type HarnessError } from '../../../../shared/harness/types'
import {
  CodexTurnFailure,
  type CodexChatInput,
  type CodexChatResult,
  type CodexProviderService,
  type CodexTurnUsage
} from '../../vendors/codex/CodexProviderService'
import { codexErrorKind } from '../../vendors/codex/protocol'
import { readOnlyCodexMcpNotice, readOnlyCodexMcpOff } from '../../vendors/codex/botApprovals'
import type { CodexSandboxProgram } from '../../vendors/codex/botSandbox'
import type { ChildPreflight, ChildPreflightContext } from '../../../run/policy/featureGates'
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
import { isAuthUnavailableText, isCapacityLimitText, providerStatusError, readProviderStatus, readUsageLimit } from '../../../orchestrator/providerErrors'
import { isMousseServerTool } from '../../../run/mcp/attachment'
import { createRuntimeToolMapper, promptStreams } from '../../../run/transcript/promptRuntime'
import { retryContextOverflowOnce } from '../../../run/transcript/retryContextOverflow'

/** A Codex run's usage as the turn sink takes it: its tokens, and the requests it made when it made any. */
function sinkUsage(usage: CodexTurnUsage): Parameters<TurnSink['usage']>[0] {
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    ...(usage.requests ? { requests: usage.requests } : {})
  }
}

/** The slice of the provider service a turn drives. */
export type CodexClient = Pick<
  CodexProviderService,
  'chat' | 'commitConversation' | 'standaloneWorkspace' | 'configured' | 'interrupt' | 'userSetup'
> & Partial<Pick<CodexProviderService, 'commitInterrupted' | 'failedThreadKept' | 'stopThread' | 'stopThreadHelpers' | 'stopHelper' | 'botSandboxProgram' | 'releaseStandaloneWorkspace'>>

/** How Codex 0.162.1 begins the message of a turn its `auth.command` failed (wire test). */
const TOKEN_COMMAND_FAILED = 'provider auth command '

/** The harness error for a plan usage limit of a managed Codex. */
export function codexUsageLimitHarnessError(instanceId?: string): AppError {
  return harnessAppError({
    code: 'rate_limited',
    message: 'Usage limit reached for your ChatGPT plan. It resets later; see Manage usage on chatgpt.com.',
    ...(instanceId ? { instanceId } : {})
  })
}

/**
 * The harness error of a turn a managed Codex (Sign in with ChatGPT) ended as failed. The adapter
 * never retries: Codex has already retried transient failures itself, and the gateway decides
 * the rest. A context overflow is returned unchanged (the overflow recovery reads it), and so is
 * anything that is not a `CodexTurnFailure`.
 */
export function codexHarnessError(error: unknown, instanceId?: string): unknown {
  if (!(error instanceof CodexTurnFailure)) return error
  const kind = codexErrorKind(error.codexErrorInfo)
  if (kind === 'contextWindowExceeded') return error
  // Codex 0.162.1 reports an HTTP failure as its status alone (`httpConnectionFailed`); the
  // upstream `error.code` (`subscription_sharing_*`) is not passed on in any field (wire test), so
  // the mapping reads the kind and the status only.
  const status = error.httpStatus
  const fail = (code: HarnessError['code'], message: string): unknown =>
    harnessAppError({ code, message, ...(instanceId ? { instanceId } : {}) })
  // The token helper failed (signed out, the account changed, Mousse not running): Codex says so
  // in its own words, with no kind or status, and retries without a bearer until it gives up.
  if (kind === 'other' && status === undefined && error.message.startsWith(TOKEN_COMMAND_FAILED))
    return fail('auth_expired', 'Mousse could not give Codex a ChatGPT token. Sign in again in Settings → Providers.')
  if (kind === 'unauthorized' || status === 401)
    return fail('auth_expired', 'ChatGPT did not accept this sign-in. Sign in again in Settings → Providers.')
  // Capacity refusals ("Codex is at capacity, please try again later") are not personal ChatGPT plan limits.
  if (isCapacityLimitText(error.message, error.additionalDetails)) {
    const raw = isCapacityLimitText(error.message) ? error.message : (error.additionalDetails ?? error.message)
    const read = readProviderStatus(raw)
    return providerStatusError(status ?? read?.status, read?.body ?? raw, {
      provider: 'codex',
      code: 'provider_rate_limited',
      errorInfo: { category: 'unavailable', retryable: false },
      cause: error
    })
  }
  if (kind === 'usageLimitExceeded' || status === 429) return codexUsageLimitHarnessError(instanceId)
  // Any other refusal with a status (a plan that cannot use this, a bad request, an outage): the provider's status
  // and message. A busy server stays one to try again.
  const refused = codexProviderError(error)
  if (refused) return refused
  if (kind === 'serverOverloaded')
    return fail('service_unavailable', 'ChatGPT is unavailable or busy right now. Try again in a moment.')
  if (kind === 'badRequest') return fail('unsupported', 'ChatGPT did not accept this request.')
  return fail('protocol', `Codex ended the turn with an error: ${error.message}`)
}

/**
 * A turn Codex ended on the provider's HTTP error (`unexpected status 400 Bad Request: …, url: …`, or a status in
 * `codexErrorInfo`) as the provider's status and message, for the transcript; a refused or dropped connection with no
 * status as the provider being unreachable. Undefined for any other failure with no error status, and for a context overflow, which the overflow recovery reads as it is. The message is already redacted.
 */
export function codexProviderError(error: CodexTurnFailure): AppError | undefined {
  const kind = codexErrorKind(error.codexErrorInfo)
  if (kind === 'contextWindowExceeded') return undefined
  const read = readProviderStatus(error.message)
  const status = error.httpStatus ?? read?.status
  // OpenAI capacity refusals can arrive as an SSE stream disconnect with no HTTP status (`codexErrorInfo: "other"`).
  if (isCapacityLimitText(error.message, error.additionalDetails)) {
    const raw = isCapacityLimitText(error.message) ? error.message : (error.additionalDetails ?? error.message)
    const rawRead = readProviderStatus(raw)
    return providerStatusError(status ?? rawRead?.status, rawRead?.body ?? raw, {
      provider: 'codex',
      code: 'provider_rate_limited',
      errorInfo: { category: 'unavailable', retryable: false },
      cause: error
    })
  }
  // The request got no answer after Codex's own retries (a refused or dropped connection): what Codex said, as the
  // provider being unreachable.
  if (status === undefined && (kind === 'httpConnectionFailed' || kind === 'responseStreamConnectionFailed' || kind === 'responseStreamDisconnected'))
    return providerStatusError(undefined, error.message, { provider: 'codex', code: 'provider_unavailable', cause: error, errorInfo: { category: 'unavailable', retryable: true } })
  if (status === undefined || status < 400) return undefined
  const authUnavailable = isAuthUnavailableText(error.message, error.additionalDetails)
  const busy = !authUnavailable && (status === 503 || kind === 'serverOverloaded')
  return providerStatusError(status, read?.body ?? error.message, { provider: 'codex', cause: error, ...(busy ? { errorInfo: { category: 'unavailable', retryable: true } } : {}) })
}

/**
 * `steer: 'native'`: `turn/steer` adds the text to the running turn. Checked live against
 * codex-cli 0.162: a steer sent while a shell command ran returned the running turn's id, the
 * command finished normally (exit 0), and the same turn went on to answer with the steer applied.
 * Nothing is cancelled, so reconciler rule 4 may deliver delegation notices into a live run.
 * A person's message is not left to wait for the reply: the service cuts the server turn and starts
 * the next one with it (`drainSteerEntry`'s `cut`). While a command, MCP call or web search runs it
 * waits instead (the hold, docs/design/steer-and-interruptions.md §2.5): Codex reports a tool only
 * when it starts, so the steer also waits out the release window after the last result.
 */
export const CODEX_CAPABILITIES: ProviderCapabilities = Object.freeze({
  steer: 'native',
  steerBoundary: 'start',
  // Spike S4 (codex app-server 0.167.0): at most 65.7 ms from a result to the next start of the same response,
  // over 216 pairs; 2 × 65.7 + 100.
  steerSettleMs: 232,
  interrupt: true,
  rollback: 'none',
  fork: 'portable',
  events: 'rich',
  containment: 'weak',
  historyInjection: 'prompt',
  mcp: true,
  childPolicy: 'enforced'
})

/**
 * Codex through `codex app-server` on the user's ChatGPT sign-in (SPEC §13.4). Codex runs its
 * own loop and tools inside the workspace (weak containment) and keeps its own thread, resumed
 * while the history fingerprint matches; prior turns otherwise go in as a prompt preamble. The
 * provider ref names the Codex thread (`sessionId`) and turn (`nativeTurnId`), so Stop and steer
 * reach the live turn through `interrupt` / `steer` as well as through the turn's signal.
 *
 * The service is read through `service()` on every turn: the profile installs it after the
 * orchestrator (and its adapter registry) is built.
 */
export class CodexAdapter implements ProviderAdapter {
  readonly driver = 'codex' as const
  readonly capabilities = CODEX_CAPABILITIES

  /**
   * `managed`: a Codex Mousse runs on a Sign in with ChatGPT connection, whose failures map to harness
   * errors. A function is asked at each failure: a managed entry on a model route reports its
   * provider's own error, as the user's Codex does.
   */
  constructor(
    private readonly service: () => CodexClient | null,
    private readonly options: { managed?: boolean | (() => boolean) } = {}
  ) {}

  private managedNow(): boolean {
    const managed = this.options.managed
    return typeof managed === 'function' ? managed() : managed === true
  }

  /** Codex reports token usage and the model's context window. */
  describe(_model: string): ModelInfo {
    return { contextUsage: 'reported' }
  }

  configured(): boolean {
    return this.service()?.configured() ?? false
  }

  /** The Codex a bot's sandbox probe starts for this entry now (`codexBotSandboxSupport`); undefined: none to start. */
  botSandboxProgram(): CodexSandboxProgram | undefined {
    return this.service()?.botSandboxProgram?.()
  }

  standaloneWorkspace(threadId: string): string | undefined {
    return this.service()?.standaloneWorkspace(threadId)
  }

  async releaseStandaloneWorkspace(threadId: string): Promise<void> {
    await this.service()?.releaseStandaloneWorkspace?.(threadId)
  }

  /**
   * What the user's own Codex setup allows for a child; nothing is changed. Mousse cannot deny a
   * Codex MCP tool call (it answers command, file and permission approvals and elicitations, but a
   * tool the user's server offers runs under Codex's own rules), so a read-only child runs with every
   * MCP server of the user's config switched off for its thread (`codexUserMcpOff`), and the caller is
   * told which. It is refused only while the config can't be read, or names a server that can't be
   * switched off; any other child still works. Codex's own subagents are left on: see `NativeHelpers`.
   */
  async childPreflight(context: ChildPreflightContext): Promise<ChildPreflight> {
    const service = this.service()
    if (!service || !context.readOnly) return null
    const { mcpServers } = await service.userSetup(context.cwd)
    if (mcpServers === null || !readOnlyCodexMcpOff(mcpServers))
      return { code: 'shared_unsupported_for_provider', message: `A read-only Codex subagent needs Mousse to read your Codex config and switch its MCP servers off for it, and it could not${mcpServers?.length ? ` (${mcpServers.join(', ')})` : ''}. Leave readOnly out, or choose another provider or model.` }
    return mcpServers.length ? { notice: readOnlyCodexMcpNotice(mcpServers) } : null
  }

  async startTurn(input: TurnInput, sink: TurnSink, ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    const service = this.service()
    if (!service) throw new Error(`${input.llmProvider} is not available in this profile`)
    const startedAt = Date.now()
    let providerRef: ProviderRef = { provider: input.llmProvider, instanceId: input.instanceId, model: input.model }
    sink.providerRef(providerRef)
    const bot = host.bot
    // A bot's turn works in its files folder: what Codex runs there without asking stays the bot's own.
    const cwd = (bot ? bot.workspace?.files ?? bot.workspace?.scratch : undefined) ?? input.cwd ?? service.standaloneWorkspace(input.threadId)
    // A turn that continues a failed one resumes the Codex thread that failure left, at the history the turn carries now:
    // nothing is compacted in between, so the thread is the one Codex holds.
    let history = input.continuesFailedRequest
      ? input.nativeHistory
      : host.context.prepareNativeContext(input.llmProvider, input.model)?.nativeHistory ?? input.nativeHistory
    if (input.continuesFailedRequest) service.commitInterrupted?.(input.threadId, history ?? '')
    const streams = promptStreams(sink)
    // One per turn: it follows each call by its id, so a computer use call's row stays held on every event.
    const toolRows = createRuntimeToolMapper({ aborted: () => input.signal.aborted })
    // Output, an accepted steer or a tool makes a replay after context overflow unsafe.
    let progressed = false
    const progress = (): void => {
      progressed = true
      sink.progress()
      ctl.heartbeat()
    }
    // The drained-turn proof for the bearer: every Mousse server call Codex announced this turn (started
    // or completed) and whether the server itself reported each one completed. The completions the
    // service adds for rows left open when a turn ends are not proof.
    const mousseCalls = new Map<string, boolean>()
    const chatInput = (): CodexChatInput => ({
      // A bot's turn runs in Codex's asking mode, and its authority answers every approval.
      permissionMode: bot ? 'ask' : input.permissionMode,
      ...(bot ? { bot } : { child: input.child }),
      threadId: input.threadId,
      instanceId: input.instanceId,
      cwd,
      model: input.model,
      prompt: input.prompt,
      images: input.images,
      signal: input.signal,
      turnPreamble: host.bridge?.turnPreamble || undefined,
      history,
      // SPEC §15.2/§15.3: the Mousse MCP server in the thread's config, the session instructions as
      // developer instructions.
      mcp: host.bridge?.mcp ?? null,
      developerInstructions: host.bridge?.sessionInstructions || undefined,
      autoCompactTokens: host.context.compactionTokens,
      ...(host.bridge?.permission?.approvals === 'never' ? { approvals: 'never' as const } : {}),
      drainSteer: () => ctl.drainSteer(),
      // An attempt that failed or was stopped still spent what it used: one retried after a context overflow included.
      onUnreturnedUsage: (used) => sink.usage(sinkUsage(used)),
      ...(ctl.drainSteerEntry ? { drainSteerEntry: (opts) => ctl.drainSteerEntry!(opts) } : {}),
      ...(host.prepareImages ? { prepareImages: host.prepareImages } : {}),
      // The hold (docs/design/steer-and-interruptions.md §2.5): offered only for a turn on it.
      ...(ctl.peekSteer ? { peekSteer: () => ctl.peekSteer!() } : {}),
      ...(ctl.mayCut ? { mayCut: (token: string) => ctl.mayCut!(token) } : {}),
      onBoundary: () => sink.boundary?.(),
      onProviderTurn: () => sink.providerTurn?.(),
      onToolAwaiting: (callId, waiting) => sink.toolAwaiting?.(callId, waiting),
      steerTaken: (token) => ctl.steerTaken?.(token),
      returnSteer: (text, token) => ctl.returnSteer?.(text, token),
      // Called once Codex has the text: its `turn/steer` was answered, or, for a cut, the server accepted the turn
      // that carries it, so the reply row splits where the interrupt landed.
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
      onTool: (event) => {
        progress()
        // A thought or a note that came before this call keeps its own row, above it; the next one starts below.
        if (event.phase === 'start' && !event.parentCallId) {
          streams.thinking.break()
          streams.text.break()
        }
        sink.tool(toolRows(event))
      },
      onToolNotification: (event) => {
        // Codex names a call of a server Mousse serves `mcp__mousse__<tool>` or `mcp__mousse-relay__<tool>`.
        if (!event.toolName || !isMousseServerTool(event.toolName)) return
        mousseCalls.set(event.callId, event.phase === 'complete' || (mousseCalls.get(event.callId) ?? false))
      },
      onHeartbeat: () => ctl.heartbeat(),
      onLineEdits: (lines) => sink.lineEdits(lines),
      onRetry: (attempt, detail) => {
        ctl.heartbeat()
        sink.retry(attempt, detail)
      },
      onSession: ({ codexThreadId, turnId }) => {
        ctl.heartbeat()
        // Codex answered turn/start (the session is named again with its turn): the model is next.
        if (turnId) sink.status?.('waiting')
        providerRef = { ...providerRef, sessionId: codexThreadId, ...(turnId ? { nativeTurnId: turnId } : {}) }
        sink.providerRef(providerRef)
      }
    })
    let result: CodexChatResult
    try {
      result = await retryContextOverflowOnce(
        () => service.chat(chatInput()),
        () => {
          const recovered = host.context.recoverOverflow()
          if (!recovered) return false
          history = recovered.nativeHistory
          return true
        },
        () => !progressed && !input.signal.aborted
      )
    } catch (error) {
      // A stopped turn, and one a usage limit ended, keep their Codex thread: the next turn resumes it (the request is in it).
      // A turn that failed otherwise leaves the record as it was.
      const limited = readUsageLimit(error) !== undefined
      if ((input.signal.aborted || limited) && host.context.nativeHistoryNow) service.commitInterrupted?.(input.threadId, host.context.nativeHistoryNow())
      // A turn that failed otherwise keeps its Codex thread only for a turn that continues it (`continuesFailedRequest`):
      // the next turn of the thread still starts a fresh one, as before.
      else if (!input.signal.aborted && service.failedThreadKept?.(input.threadId)) sink.sessionKept?.()
      // A managed run still reports the failure behind a usage limit to the harness gateway, which maps it itself.
      // The typed limit stays on the mapped error as its cause: that is how the run's pause reads the reset time and window.
      if (this.managedNow() && !input.signal.aborted) {
        // Every limit the service read (`usageLimitExceeded`, `rateLimitExceeded`, a 429, or an old server's text alone)
        // is `rate_limited` here, whatever kind the failure behind it carried.
        if (limited) {
          const mapped = codexUsageLimitHarnessError(input.instanceId)
          throw new AppError({ code: mapped.code, message: mapped.message, details: mapped.details, errorInfo: mapped.errorInfo }, error)
        }
        throw codexHarnessError(error, input.instanceId)
      }
      // The provider refused the request: the transcript shows its status and message.
      if (error instanceof CodexTurnFailure && !input.signal.aborted) throw codexProviderError(error) ?? error
      throw error
    }
    const totalResponseTimeMs = Date.now() - startedAt
    const usage = {
      input: result.usage?.input ?? 0,
      output: result.usage?.output ?? 0,
      cacheRead: result.usage?.cacheRead ?? 0,
      cacheWrite: result.usage?.cacheWrite ?? 0
    }
    const totalTokensUsed = result.usage?.totalTokens
    const tokensPerSecond =
      result.usage && totalResponseTimeMs > 0 ? Math.round((usage.output / totalResponseTimeMs) * 1000 * 10) / 10 : undefined
    const realModelName = result.model !== input.model ? result.model : undefined
    if (result.usage) {
      sink.providerMetrics({
        realModelName,
        totalResponseTimeMs,
        totalTokensUsed,
        tokensPerSecond,
        usage: {
          ...usage,
          ...(result.usage.reasoning !== undefined ? { reasoning: result.usage.reasoning } : {}),
          totalTokens: result.usage.totalTokens,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
        },
        context: result.usage.context ? { ...result.usage.context, modelName: result.model } : undefined,
        ...(result.usage.quota?.length ? { quota: result.usage.quota } : {}),
        ...(result.resumeLost ? { resumeLost: true } : {})
      })
      sink.usage(sinkUsage(result.usage))
    } else sink.providerMetrics({ realModelName, totalResponseTimeMs, ...(result.resumeLost ? { resumeLost: true } : {}) })
    streams.thinking.complete()
    service.commitConversation(input.threadId, host.context.nativeHistoryAfterTurn(result.text))
    streams.text.complete(result.text)
    const contextKey = `${input.llmProvider}:${input.model}`
    return {
      text: result.text,
      aborted: input.signal.aborted,
      modelName: realModelName ?? input.model,
      totalResponseTimeMs,
      totalTokensUsed,
      tokensPerSecond,
      usage,
      contextSignature: contextKey,
      contextModelKey: contextKey,
      nativeMessages: [],
      providerRef: { ...providerRef, sessionId: result.codexThreadId, nativeTurnId: result.turnId },
      drain: { mousseCalls: mousseCalls.size, toolsSettled: [...mousseCalls.values()].every(Boolean) }
    }
  }

  /** Interrupts the live Codex turn of `ref` (`turn/interrupt`); Stop also aborts the turn's signal. */
  async interrupt(ref: ProviderRef): Promise<'interrupted' | 'not_active'> {
    return (await this.service()?.interrupt(ref.sessionId)) ?? 'not_active'
  }

  /**
   * Stop: the thread's commands (its helpers' too) that Codex still runs after the interrupt are
   * killed with everything they started. Rejects when one could not be stopped.
   */
  async stopThread(threadId: string): Promise<'stopped' | 'not_active'> {
    return (await this.service()?.stopThread?.(threadId)) ?? 'not_active'
  }

  async stopNativeHelpers(threadId: string): Promise<void> {
    await this.service()?.stopThreadHelpers?.(threadId)
  }

  /** Stop of a native helper's mirror thread: Codex interrupts that helper's own turn (CodexProviderService.stopHelper). */
  async stopNativeHelper(hostThreadId: string, agentId: string): Promise<'stopped' | 'not_active'> {
    return this.service()?.stopHelper?.(hostThreadId, agentId) ?? 'not_active'
  }

  /**
   * No native fork yet: `thread/fork` exists but Mousse does not map turn ordinals to Codex turns.
   * Null makes a fork use the portable `full_summary` handoff (SPEC §16.2).
   */
  async forkSession(_ref: ProviderRef, _atTurnOrdinal: number): Promise<ProviderRef | null> {
    return null
  }
}
