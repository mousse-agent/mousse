import type { CursorChatInput, CursorChatResult } from '../../cursor/session'
import type { ProviderRef } from '../../../run/types'
import type { AdapterHost, ModelInfo, ProviderAdapter, ProviderCapabilities, TurnControl, TurnInput, TurnResult, TurnSink } from '../../adapter'
import { createRuntimeToolMapper, promptStreams } from '../../../run/transcript/promptRuntime'

/**
 * Cursor runs its own agent loop and tools in the project workspace (weak containment) through
 * the Cursor SDK in a host process. It streams text, thinking and tool calls (rich events),
 * approves its tools itself, and keeps its own agent per thread, resumed while the history
 * fingerprint matches. Steers cancel the run and are sent as the next one.
 */
export const CURSOR_CAPABILITIES: ProviderCapabilities = Object.freeze({
  steer: 'interrupt_restart',
  // Cursor reports a tool when it starts. Its gaps were never measured (it needs an account), so a held steer waits
  // for the run to end, or Send now (strict release).
  steerBoundary: 'start',
  steerSettleMs: null,
  interrupt: true,
  rollback: 'none',
  fork: 'portable',
  events: 'rich',
  containment: 'weak',
  historyInjection: 'prompt',
  mcp: true,
  // Cursor cannot hold a delegated child to read-only.
  childPolicy: 'isolated_only'
})

/** The slice of the Cursor runtime a turn drives. */
export interface CursorTurnClient {
  chat(input: CursorChatInput): Promise<CursorChatResult>
  commitConversation(threadId: string, history: string): void
  /** Per-thread private working directory when a chat has no project workspace. */
  standaloneWorkspace?(threadId: string): string
  /** Removes that folder for a thread deleted for good (`ProviderAdapter.releaseStandaloneWorkspace`). */
  releaseStandaloneWorkspace?(threadId: string): Promise<void>
  configured(): boolean
  interrupt(agentId: string | undefined): Promise<'interrupted' | 'not_active'>
}

export class CursorAdapter implements ProviderAdapter {
  readonly driver = 'cursor' as const
  readonly capabilities = CURSOR_CAPABILITIES

  constructor(private readonly client: () => CursorTurnClient | null, private readonly label = 'Grok Build') {}

  /** Cursor reports usage per turn but publishes no context window. */
  describe(_model: string): ModelInfo {
    return { contextUsage: 'none' }
  }

  configured(): boolean {
    return this.client()?.configured() ?? false
  }

  standaloneWorkspace(threadId: string): string | undefined {
    return this.client()?.standaloneWorkspace?.(threadId)
  }

  async releaseStandaloneWorkspace(threadId: string): Promise<void> {
    await this.client()?.releaseStandaloneWorkspace?.(threadId)
  }

  async startTurn(input: TurnInput, sink: TurnSink, ctl: TurnControl, host: AdapterHost): Promise<TurnResult> {
    const client = this.client()
    const cwd = input.cwd ?? client?.standaloneWorkspace?.(input.threadId)
    if (!client || !cwd) throw new Error(`${this.label} requires a project workspace`)
    const startedAt = Date.now()
    const providerRef: ProviderRef = { provider: input.llmProvider, instanceId: input.instanceId, model: input.model }
    sink.providerRef(providerRef)
    const streams = promptStreams(sink)
    // One per turn: it follows each call by its id, so a computer use call's row stays held on every event.
    const toolRows = createRuntimeToolMapper({ aborted: () => input.signal.aborted })
    const progress = (): void => {
      sink.progress()
      ctl.heartbeat()
    }
    // The drained-turn proof for the bearer: Cursor's updates do not name the MCP server, so every
    // tool call it started must reach its own completed update.
    const toolCalls = new Map<string, 'running' | 'completed' | 'unfinished'>()
    const result = await client.chat({
      threadId: input.threadId,
      cwd,
      model: input.model,
      prompt: input.prompt,
      ...(input.images ? { images: input.images } : {}),
      signal: input.signal,
      ...(host.bridge?.turnPreamble ? { turnPreamble: host.bridge.turnPreamble } : {}),
      ...(input.nativeHistory !== undefined ? { history: input.nativeHistory } : {}),
      // SPEC §15.2: the Mousse MCP server over HTTP, and the shared guidance in the first prompt.
      mcp: host.bridge?.mcp ?? null,
      ...(host.bridge?.sessionInstructions ? { orchestrationInstructions: host.bridge.sessionInstructions } : {}),
      ...(host.bot ? { bot: true as const } : {}),
      ...(input.child && !host.bot ? { delegated: true as const } : {}),
      drainSteer: () => ctl.drainSteer(),
      // Per drain, with its token (docs/design/steer-and-interruptions.md §2.6, §2.7): read only once the run that
      // carries it started, handed back otherwise.
      ...(ctl.drainSteerEntry ? { drainSteerEntry: (opts?: { expect?: Array<'cut' | 'native' | 'hold'> }) => ctl.drainSteerEntry!(opts) } : {}),
      ...(host.prepareImages ? { prepareImages: host.prepareImages } : {}),
      // The hold: offered only for a turn on it.
      ...(ctl.peekSteer ? { peekSteer: () => ctl.peekSteer!() } : {}),
      ...(ctl.mayCut ? { mayCut: (token: string) => ctl.mayCut!(token) } : {}),
      steerTaken: (token) => ctl.steerTaken?.(token),
      returnSteer: (text, token) => ctl.returnSteer?.(text, token),
      onBoundary: () => sink.boundary?.(),
      onProviderTurn: () => {
        sink.providerTurn?.()
        // The run was sent to the agent: the turn is no longer starting, and the model is next.
        sink.status?.('waiting')
      },
      onSteer: (steer, token) => {
        progress()
        // The reply goes on below the steered message: what it wrote before keeps its row, above it.
        streams.thinking.break()
        streams.text.break()
        sink.steerAccepted(steer, token)
      },
      onText: (content) => {
        progress()
        streams.text.update(content)
      },
      onTextSeparator: (atOffset, sep) => streams.text.markSyntheticSeparator(atOffset, sep),
      onThinking: (content) => {
        progress()
        streams.thinking.update(content)
      },
      onTool: (event) => {
        if (event.phase === 'start') toolCalls.set(event.callId, 'running')
        else toolCalls.set(event.callId, event.status === 'unfinished' ? 'unfinished' : 'completed')
        progress()
        // A thought or a note that came before this call keeps its own row, above it; the next one starts below.
        if (event.phase === 'start') {
          streams.thinking.break()
          streams.text.break()
        }
        sink.tool(toolRows(event))
      },
      // The ref names the agent once there is one, so stop and terminate find its run.
      onSession: (agentId) => sink.providerRef({ ...providerRef, sessionId: agentId })
    })
    streams.thinking.complete()
    const usage = result.usage
      ? { input: result.usage.inputTokens, output: result.usage.outputTokens, cacheRead: result.usage.cacheReadTokens, cacheWrite: result.usage.cacheWriteTokens }
      : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    if (result.usage) sink.usage(usage)
    // The reply joins the transcript once, stopped or not. A turn whose host ended commits nothing:
    // its agent is gone, so the next turn hands the history over.
    client.commitConversation(input.threadId, host.context.nativeHistoryAfterTurn(result.text))
    const aborted = result.interrupted || input.signal.aborted
    // A stopped reply stays open: the orchestrator keeps it as the incomplete reply.
    if (!aborted) streams.text.complete(result.text)
    const contextKey = `${input.llmProvider}:${input.model}`
    return {
      text: result.text,
      // A stopped turn, or one whose host ended, ends as interrupted and is never replayed.
      aborted,
      modelName: input.model,
      totalResponseTimeMs: Date.now() - startedAt,
      ...(result.usage ? { totalTokensUsed: usage.input + usage.output + usage.cacheRead + usage.cacheWrite } : {}),
      usage,
      contextSignature: contextKey,
      contextModelKey: contextKey,
      nativeMessages: [],
      providerRef,
      drain: { toolCalls: toolCalls.size, toolsSettled: [...toolCalls.values()].every((status) => status === 'completed') }
    }
  }

  async interrupt(ref: ProviderRef): Promise<'interrupted' | 'not_active'> {
    const client = this.client()
    return client ? client.interrupt(ref.sessionId) : 'not_active'
  }

  /** No native fork: a fork uses the portable handoff (SPEC §16.2). */
  async forkSession(_ref: ProviderRef, _atTurnOrdinal: number): Promise<ProviderRef | null> {
    return null
  }
}
