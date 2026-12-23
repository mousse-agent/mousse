import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import {
  INTERRUPTED_SUMMARY,
  taskEndSummary,
  type ActivityInterruptedBy,
  type ActivityPatch,
  type ProviderToolEvent
} from '../../../../shared/agentActivity'
import { recordSubagentCall, toolResultText } from '../../../../shared/subagentTools'
import { mousseToolOfName, USE_TOOL, useToolTargetOf } from '../../../../shared/cuaActivity'
import { claudeActivityComplete, claudeActivityStart, claudeCallContext, type ClaudeCallContext } from './claudeActivity'
import type { ClaudeMetricsCollector } from './metrics'
import { observeRateLimit, RejectedWindows } from './usageLimit'
import { retryCause, type ProviderRetries } from '../../../../shared/providerRetry'

/**
 * Launch arguments every turn adds. Claude Code sends a headless session (as the SDK runs it) no
 * thinking text unless the session asks for a display: thought rows would show "Thinking" and nothing else.
 */
export const CLAUDE_TURN_EXTRA_ARGS: Readonly<Record<string, string>> = { 'thinking-display': 'summarized' }

/** The result a steer's cut produced for the message being written, not the end of the turn. */
function isAbortedResult(message: SDKMessage): boolean {
  if (message.type !== 'result') return false
  const reason = (message as { terminal_reason?: unknown }).terminal_reason
  return reason === 'aborted_streaming' || reason === 'aborted_tools'
}

/**
 * Tools whose running call a `now` message leaves alone while it cuts the reply (seen on Claude Code 2.1.354): the call
 * ends on its own and its result is kept. An MCP call is cancelled instead, and so is WebFetch.
 */
const RUNS_ON_THROUGH_A_CUT: ReadonlySet<string> = new Set(['Bash', 'Write'])

/** Where a turn's frames are reported; the slice of the chat input the stream needs. */
export interface TurnFrameSink {
  onText: (text: string) => void
  onThinking?: (text: string) => void
  /** The frames put `sep` into the cumulative text at `atOffset` (between blocks, or at a steer): not the model's words. */
  onTextSeparator?: (atOffset: number, sep: string) => void
  /** As `onTextSeparator`, for the cumulative thinking. */
  onThinkingSeparator?: (atOffset: number, sep: string) => void
  onTool?: (event: ProviderToolEvent) => void
  /** What Claude is doing while it shows nothing: `waiting`, its first frame of the turn came; `reasoning`, a thinking block began. */
  onStatus?: (status: 'waiting' | 'reasoning') => void
  /**
   * Claude Code tries a failed request of this turn again (`api_retry`). `noResponse`: the API sent no headers in
   * time; that retry has its own small cap, so `maxAttempts` is left out.
   */
  onRetry?: (retry: { attempt: number; maxAttempts?: number; delayMs?: number; noResponse?: boolean; cause?: string }) => void
  /**
   * Claude Code compacts the session inside the turn: `start` at its `compacting` status, `complete` at its compact
   * boundary (the conversation before it is now a summary), `unchanged` when it found too little to compact, `failed`
   * when it gave up; after either it goes on with the full history.
   */
  onCompaction?: (phase: 'start' | 'complete' | 'unchanged' | 'failed') => void
}

/**
 * What one turn has streamed so far: the reply text, the thinking, the tools in flight and the
 * session id. Both ways of running a turn (a one-shot query and a live one) feed their frames here;
 * what a result means stays with the caller.
 */
/** The model Claude Code names on a message it made up itself, with no request to the model. */
const SYNTHETIC_MODEL = '<synthetic>'

export class TurnFrames {
  text = ''
  thinking = ''
  sessionId: string | undefined
  readonly tools = new Map<string, string>()
  /**
   * What each open call's result reader needs of its arguments (their kind and a few short fields,
   * never the arguments), so a call with huge arguments is still read as what it is. Dropped when the
   * call closes.
   */
  private readonly contexts = new Map<string, ClaudeCallContext>()
  /** A Mousse subagent call's bounded record input (its title, subagent and delegation id), per open call. */
  private readonly recordInputs = new Map<string, Record<string, unknown>>()
  /** The tool each open bot `use_tool` call runs, once its arguments are in: every later event of the call says it. */
  private readonly useToolTargets = new Map<string, string>()
  /** The call a subagent's call ran under, per open call. */
  private readonly parents = new Map<string, string | undefined>()
  /** Open calls whose result was a hand-off placeholder: only these end on their task's notification. */
  private readonly handedOff = new Set<string>()
  /** A task's end that arrived before its call's placeholder result, kept until that result says whether it is the call's end. */
  private readonly earlyEnds = new Map<string, Record<string, unknown>>()
  /** The task Claude Code runs an open call as (`task_started`): Send now stops it by this id. */
  private readonly taskIds = new Map<string, string>()
  /** Open subagent calls Claude Code moved to the background, or that could not be moved there. */
  private readonly backgrounded = new Set<string>()
  private readonly unmovable = new Set<string>()
  /**
   * Open root calls whose whole `assistant` message arrived: their input is complete, so Claude Code runs them. One
   * that is still open without it when the next root message starts, or an aborted result comes, was dropped before it
   * ran (an immediate message cut its input as it streamed, spike S1): no result will ever come for it.
   */
  private readonly inputComplete = new Set<string>()
  /** The turn's own assistant message is still being written: more calls may follow the ones it has issued. */
  private writing = false
  /** Where the text of the current segment starts (a steer starts a new one); a result fills it in when it streamed nothing. */
  segmentStart = 0
  /**
   * What Claude Code wrote as the model's words without asking the model (`<synthetic>` assistant messages, such as the
   * "No response requested." it writes on resuming an interrupted session). A result that only repeats one of them is
   * not the model's answer (`resultText`).
   */
  private readonly syntheticTexts = new Set<string>()
  /** The turn was stopped (the caller's cancel): a call a Stop's aborted result drops reads as stopped. */
  stopped: () => boolean = () => false
  /** The plan windows Claude Code rejected during this turn (a one-shot query; a live run keeps its own). */
  readonly rateLimits = new RejectedWindows()
  /** A frame of this turn arrived. */
  private heard = false
  /** Claude Code compacts the session now. */
  private compacting = false
  /**
   * The retries Claude Code made of the turn's current request (`api_retry`), until the provider answers it: a result
   * that fails after them failed after that many retries.
   */
  retries: ProviderRetries | undefined

  constructor(
    private readonly sink: TurnFrameSink,
    private readonly metrics: ClaudeMetricsCollector
  ) {}

  /** What waits for the next assistant message to start: a steer's place in the reply (`atNextMessage`). */
  private readonly nextMessage: Array<() => void> = []

  /**
   * Runs `run` once the message being written has ended: its aborted result arrives (after a steer's cut) or the next
   * top-level assistant message starts. After a steer is pushed Claude Code still sends the rest of the
   * message it was writing, until its cut lands; the steer's place in the reply is there. That place says nothing
   * about whether Claude Code read the steer: an interrupt's message starts there too. What still waits when the turn
   * ends is dropped with the turn.
   */
  atNextMessage(run: () => void): void {
    this.nextMessage.push(run)
  }

  private flushNextMessage(): void {
    for (const run of this.nextMessage.splice(0)) run()
  }

  /** Claude has the turn's prompt and has sent nothing back yet: said once, at the turn's first frame or when the prompt reached a ready process. */
  waiting(): void {
    if (this.heard) return
    this.heard = true
    this.sink.onStatus?.('waiting')
  }

  /**
   * A retry frame names no agent. While a subagent of this turn runs it may be the subagent's request, so it is not
   * shown as the turn's: the subagent's row already says it works.
   */
  private observeRetry(frame: Record<string, unknown>): void {
    if (frame.parent_tool_use_id != null || this.subagentOpen()) return
    const noResponse = frame.no_response !== undefined && frame.no_response !== null
    const attempt = typeof frame.attempt === 'number' && frame.attempt >= 1 ? Math.floor(frame.attempt) : 1
    const maxAttempts = typeof frame.max_retries === 'number' && !noResponse ? frame.max_retries : undefined
    this.retries = { attempt, ...(maxAttempts ? { max: maxAttempts } : {}) }
    this.sink.onRetry?.({
      attempt,
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
      ...(typeof frame.retry_delay_ms === 'number' ? { delayMs: frame.retry_delay_ms } : {}),
      ...(noResponse ? { noResponse: true } : {}),
      cause: noResponse ? 'no answer yet' : retryCause(typeof frame.error_status === 'number' ? frame.error_status : null, typeof frame.error === 'string' ? frame.error : undefined)
    })
  }

  /** A subagent call of this turn is open, or a call a subagent made. */
  private subagentOpen(): boolean {
    for (const [callId, name] of this.tools) {
      if (this.parents.get(callId) || this.contexts.get(callId)?.kind === 'subagent' || name === 'Agent' || name === 'Task') return true
    }
    return false
  }

  /**
   * One `start` and one end for each compaction. Claude Code says `compacting`, then clears the status with a
   * `compact_result`; its boundary follows a success. A model reply or a result with neither means it is over too:
   * nothing may wait for a compaction that ended unseen.
   */
  private observeCompaction(message: SDKMessage): void {
    const frame = message as { type: string; subtype?: unknown; status?: unknown; compact_result?: unknown; compact_error?: unknown; parent_tool_use_id?: unknown; event?: { type?: unknown } }
    if (frame.type === 'system' && frame.subtype === 'status' && frame.status === 'compacting') {
      if (this.compacting) return
      this.compacting = true
      this.sink.onCompaction?.('start')
      return
    }
    if (frame.type === 'system' && frame.subtype === 'compact_boundary') {
      this.compacting = false
      this.sink.onCompaction?.('complete')
      return
    }
    if (!this.compacting) return
    const failed = frame.type === 'system' && frame.subtype === 'status' && frame.compact_result === 'failed'
    const wentOn = frame.type === 'result' || (frame.type === 'stream_event' && frame.parent_tool_use_id == null && frame.event?.type === 'message_start')
    if (!failed && !wentOn) return
    this.compacting = false
    this.sink.onCompaction?.(failed && frame.compact_error === 'too_few_groups' ? 'unchanged' : 'failed')
  }

  private isSubagent(callId: string): boolean {
    const name = this.tools.get(callId)
    return this.contexts.get(callId)?.kind === 'subagent' || name === 'Agent' || name === 'Task'
  }

  /**
   * The turn's own subagent calls still in the foreground that Claude Code runs as a task (open, `task_started` seen,
   * not handed off, not moved): a steer moves each to the background by its id before it is pushed. One that could not
   * be moved is waited for instead. A subagent call with no task yet is left out: Claude Code cannot move it
   * (`backgroundTasks` answers false), and the push drops it while its input still streams (spike S1).
   */
  foregroundSubagents(): string[] {
    return [...this.tools.keys()].filter((callId) =>
      !this.parents.get(callId) && this.isSubagent(callId) && this.taskIds.has(callId) && !this.handedOff.has(callId) && !this.backgrounded.has(callId) && !this.unmovable.has(callId))
  }

  /** Claude Code moved the subagent call `callId` to the background: a later steer does not move it again. */
  markBackgrounded(callId: string): void {
    if (this.tools.has(callId)) this.backgrounded.add(callId)
  }

  /**
   * The turn's own calls a person's steer stops: open root calls that are not subagents, or subagents that could not be
   * moved, with the task each runs as when Claude Code named one. A call whose input still streams is left out: the
   * steer's push alone drops it before it runs (spike S1), and an interrupt would also stop background work.
   */
  foregroundCalls(): Array<{ callId: string; taskId?: string; toolName: string }> {
    return [...this.tools.keys()]
      .filter((callId) => !this.parents.get(callId) && !this.handedOff.has(callId) && (!this.isSubagent(callId) || this.unmovable.has(callId)) &&
        (this.inputComplete.has(callId) || this.taskIds.has(callId)))
      .map((callId) => {
        const taskId = this.taskIds.get(callId)
        const toolName = this.tools.get(callId)!
        return taskId ? { callId, taskId, toolName } : { callId, toolName }
      })
  }

  /**
   * Whether a person's steer goes in as `now` (it cuts the reply being written) rather than `next` (Claude Code reads it
   * once the whole message is written and every call in it has run). `now` with none of the turn's own calls running.
   * Also `now` while the model still writes and exactly one call it issued runs, if that call survives the cut: it ends
   * on its own, no further call starts, and the steer is read right after it. With a second call issued, Claude Code
   * would tell the model the person refused the waiting one, so those run first.
   */
  steerCutsReply(): boolean {
    if (this.foregroundCalls().length === 0) return true
    if (!this.writing) return false
    const issued = [...this.tools].filter(([callId]) =>
      !this.parents.get(callId) && !this.handedOff.has(callId) && !this.backgrounded.has(callId) && (this.inputComplete.has(callId) || this.taskIds.has(callId)))
    return issued.length === 1 && RUNS_ON_THROUGH_A_CUT.has(issued[0]![1])
  }

  /** Claude Code could not move the subagent call `callId` to the background: the turn waits for it. */
  markNotMovable(callId: string): void {
    if (this.tools.has(callId)) this.unmovable.add(callId)
  }

  /** A steer cut the turn here: what follows is a new paragraph. */
  breakParagraph(): void {
    if (this.text) this.appendTextSeparator()
    this.segmentStart = this.text.length
  }

  /** A paragraph break of the frames' own between two parts of the text. */
  private appendTextSeparator(): void {
    this.sink.onTextSeparator?.(this.text.length, '\n\n')
    this.text += '\n\n'
  }

  /**
   * A result's text when it may fill in a segment that streamed nothing: never one that only repeats a message Claude
   * Code made up itself, which would reach the reader as the model's answer.
   */
  resultText(result: string): string {
    return this.syntheticTexts.has(result.trim()) ? '' : result
  }

  /** The turn streamed no text of its own since the last break. */
  get segmentEmpty(): boolean {
    return this.text.length === this.segmentStart
  }

  observe(message: SDKMessage, measure = true): void {
    if (measure) this.metrics.observe(message)
    observeRateLimit(message, this.rateLimits)
    this.sessionId = message.session_id || this.sessionId
    // The message being written ended (an aborted result, after a steer's cut) or the next one starts. A result that ends
    // the turn places nothing: what follows it, if anything, is a later turn's, which starts with a message of its own
    // (or the steer's read places it). A break placed there would end the reply with an empty paragraph, which the
    // turn's result text then fills in again (issue #919).
    if ((message.type === 'stream_event' && message.event.type === 'message_start' && !message.parent_tool_use_id) || isAbortedResult(message)) {
      this.closeDropped(message.type === 'result')
      this.flushNextMessage()
    }
    if (message.type === 'result') this.writing = false
    if (message.type === 'stream_event' && !message.parent_tool_use_id) {
      if (message.event.type === 'message_start') this.writing = true
      else if (message.event.type === 'message_stop' || (message.event.type === 'message_delta' && message.event.delta.stop_reason)) this.writing = false
    }
    this.waiting()
    // The provider answered: the retries before were of a request that went through.
    if (message.type === 'stream_event' && !message.parent_tool_use_id) this.retries = undefined
    if (message.type === 'system' && (message as { subtype?: unknown }).subtype === 'api_retry') this.observeRetry(message as unknown as Record<string, unknown>)
    this.observeCompaction(message)
    if (message.type === 'stream_event') {
      const event = message.event
      if (event.type === 'content_block_delta' && !message.parent_tool_use_id) {
        // An empty delta (a block whose text is omitted streams one) adds nothing to show.
        if (event.delta.type === 'text_delta' && event.delta.text) {
          this.text += event.delta.text
          this.sink.onText(this.text)
        }
        if (event.delta.type === 'thinking_delta' && event.delta.thinking) {
          this.thinking += event.delta.thinking
          this.sink.onThinking?.(this.thinking)
        }
      }
      // Each thinking block is a paragraph of its own, and so is each text block (a note before a tool call, then the answer).
      if (event.type === 'content_block_start' && event.content_block.type === 'thinking' && !message.parent_tool_use_id) {
        // An empty block before it left no paragraph to end.
        if (/\S$/.test(this.thinking)) {
          this.sink.onThinkingSeparator?.(this.thinking.length, '\n\n')
          this.thinking += '\n\n'
        }
        // Its text may come late, or not at all: the model is reasoning meanwhile.
        this.sink.onStatus?.('reasoning')
      }
      if (event.type === 'content_block_start' && event.content_block.type === 'text' && !message.parent_tool_use_id && /\S$/.test(this.text))
        this.appendTextSeparator()
      if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') {
        const parent = message.parent_tool_use_id ?? undefined
        // A call of a subagent this turn does not have open (a background agent of an earlier turn) is not this turn's.
        if (parent && !this.tools.has(parent)) return
        this.open(event.content_block.id, event.content_block.name, parent)
        // A subagent call's row is marked as recorded from the start, before its arguments are known.
        const record = recordSubagentCall(event.content_block.name, undefined, {})
        const activity = claudeActivityStart(event.content_block.name, undefined, !parent)
        this.sink.onTool?.({
          phase: 'start',
          callId: event.content_block.id,
          title: event.content_block.name,
          toolName: event.content_block.name,
          ...(record ? { record } : {}),
          ...(activity ? { activity } : {}),
          ...(parent ? { parentCallId: parent } : {})
        })
      }
    }
    if (message.type === 'assistant' && (message.message as { model?: unknown }).model === SYNTHETIC_MODEL && Array.isArray(message.message.content)) {
      const said = message.message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('').trim()
      if (said) this.syntheticTexts.add(said)
    }
    // A tool_use block's arguments are complete only in the assistant message that holds it.
    if (message.type === 'assistant' && Array.isArray(message.message.content))
      for (const block of message.message.content) {
        if (block.type !== 'tool_use') continue
        const parent = message.parent_tool_use_id ?? undefined
        // A subagent's calls may not have streamed a start of their own: the message that holds them opens them,
        // but only under a call this turn has open (a background agent of an earlier turn keeps sending frames).
        if (!this.tools.has(block.id) && parent && this.tools.has(parent)) this.open(block.id, block.name, parent)
        if (!this.tools.has(block.id)) continue
        const name = this.tools.get(block.id)!
        const input = record(block.input) ?? {}
        const isRoot = !this.parents.get(block.id)
        if (isRoot) this.inputComplete.add(block.id)
        // The arguments are known now: a subagent call's row names its subagent before the call returns,
        // and every other call gets the typed fields its arguments carry.
        const subagentRecord = recordSubagentCall(block.name, block.input, {})
        const activity = claudeActivityStart(name, input, isRoot)
        this.contexts.set(block.id, claudeCallContext(name, input, isRoot))
        if (subagentRecord) this.recordInputs.set(block.id, subagentRecord.input)
        const useToolTarget = mousseToolOfName(name) === USE_TOOL ? useToolTargetOf(input) : undefined
        if (useToolTarget) this.useToolTargets.set(block.id, useToolTarget)
        if (subagentRecord || activity) {
          this.sink.onTool?.({
            phase: 'start',
            callId: block.id,
            title: name,
            toolName: name,
            ...(useToolTarget ? { useToolTarget } : {}),
            ...(subagentRecord ? { record: subagentRecord } : {}),
            ...(activity ? { activity } : {}),
            ...(this.parents.get(block.id) ? { parentCallId: this.parents.get(block.id) } : {})
          })
        }
      }
    if (message.type === 'user' && Array.isArray(message.message.content)) {
      const results = message.message.content.filter((block) => block.type === 'tool_result')
      for (const block of results) {
        if (block.type !== 'tool_result' || !this.tools.has(block.tool_use_id)) continue
        const callId = block.tool_use_id
        const title = this.tools.get(callId)!
        const text = toolResultText(block.content)
        const isError = block.is_error === true
        const subagentRecord = recordSubagentCall(title, this.recordInputs.get(callId), { text, isError })
        // `tool_use_result` is the message's one structured output: it is this call's only when it answers one call.
        const completion = claudeActivityComplete(
          this.contexts.get(callId) ?? claudeCallContext(title, undefined, !this.parents.get(callId)),
          results.length === 1 ? message.tool_use_result : undefined,
          text,
          isError
        )
        if (completion.handedOff) {
          // The call returned a placeholder and the work goes on: the row stays open until its notification
          // or the end of the turn, which closes it as handed off (a subagent) or without a result.
          this.handedOff.add(callId)
          if (completion.activity) this.sink.onTool?.({ phase: 'update', callId, title, toolName: title, activity: completion.activity })
          const early = this.earlyEnds.get(callId)
          if (early) this.endTask(callId, early)
          continue
        }
        const useToolTarget = this.useToolTargets.get(callId)
        this.sink.onTool?.({
          phase: 'complete',
          callId,
          title,
          ...(subagentRecord ? { record: subagentRecord } : {}),
          ...(completion.activity ? { toolName: title, activity: completion.activity } : {}),
          ...(useToolTarget ? { useToolTarget } : {})
        })
        this.forget(callId)
      }
    }
    if (message.type === 'system') this.observeTask(message as unknown as Record<string, unknown>)
  }

  private open(callId: string, name: string, parent: string | undefined): void {
    this.tools.set(callId, name)
    this.parents.set(callId, parent)
    this.contexts.set(callId, claudeCallContext(name, undefined, !parent))
  }

  private forget(callId: string): void {
    this.tools.delete(callId)
    this.contexts.delete(callId)
    this.recordInputs.delete(callId)
    this.useToolTargets.delete(callId)
    this.parents.delete(callId)
    this.handedOff.delete(callId)
    this.earlyEnds.delete(callId)
    this.taskIds.delete(callId)
    this.backgrounded.delete(callId)
    this.unmovable.delete(callId)
    this.inputComplete.delete(callId)
  }

  /**
   * Root calls the message being written announced that never got their whole `assistant` message: the message ended
   * (the next root message starts, or an aborted result came) with their input cut off, so Claude Code never ran them
   * and no result will come. They close as without a result; left open, a held steer would wait for them until the
   * turn ends.
   */
  private closeDropped(atAbortedResult: boolean): void {
    // A Stop's aborted result dropped it: it reads as stopped, like every other call the Stop ended.
    const reason: Extract<ActivityInterruptedBy, 'stop' | 'no_result'> = atAbortedResult && this.stopped() ? 'stop' : 'no_result'
    for (const [callId, title] of [...this.tools]) {
      if (this.parents.get(callId) || this.inputComplete.has(callId) || this.handedOff.has(callId) || this.taskIds.has(callId)) continue
      this.sink.onTool?.({
        phase: 'complete',
        callId,
        title,
        toolName: title,
        activity: { status: 'interrupted', interruptedBy: reason, summary: INTERRUPTED_SUMMARY[reason] }
      })
      this.forget(callId)
    }
  }

  /**
   * A task's own frames. `task_started` names the task of an open call (and says whether it was handed
   * off). A foreground command or agent that runs a while is a task too, and reports its end before its
   * result: that end is the result's to settle, so `task_notification` closes only a call whose result
   * was a hand-off placeholder. A call this turn does not have open is not touched: a notification that
   * arrives after the turn settled belongs to the continuation run.
   */
  private observeTask(frame: Record<string, unknown>): void {
    const callId = typeof frame.tool_use_id === 'string' ? frame.tool_use_id : undefined
    const title = callId ? this.tools.get(callId) : undefined
    if (!callId || title === undefined) return
    const kind = this.contexts.get(callId)?.kind
    if (frame.subtype === 'task_started') {
      const taskId = typeof frame.task_id === 'string' ? frame.task_id : undefined
      const background = frame.is_backgrounded === true && kind === 'subagent'
      if (taskId) this.taskIds.set(callId, taskId)
      if (background) this.backgrounded.add(callId)
      // A task now: Claude Code can move it, so a steer tries again rather than wait for it.
      if (this.unmovable.delete(callId)) this.sink.onTool?.({ phase: 'update', callId, title, toolName: title, activity: { notMovable: false } as ActivityPatch })
      if ((kind !== 'subagent' && kind !== 'command') || (!taskId && !background)) return
      this.sink.onTool?.({
        phase: 'update',
        callId,
        title,
        toolName: title,
        activity: { kind, ...(taskId ? { nativeId: taskId } : {}), ...(background ? { background: true } : {}) } as ActivityPatch
      })
      return
    }
    if (frame.subtype !== 'task_notification') return
    if (this.handedOff.has(callId)) this.endTask(callId, frame)
    // Kept in case the placeholder result is still to come; a result that is the call's own ends it first.
    else this.earlyEnds.set(callId, frame)
  }

  /** The end of a handed-off call's task: done, failed or stopped, with the task's own summary. */
  private endTask(callId: string, frame: Record<string, unknown>): void {
    const title = this.tools.get(callId)
    if (title === undefined) return
    const kind = this.contexts.get(callId)?.kind
    const summary = taskEndSummary(frame.summary, kind)
    const usage = record(frame.usage)
    const duration = typeof usage?.duration_ms === 'number' && (kind === 'subagent' || kind === 'command' || kind === 'agent_workflow') ? usage.duration_ms : undefined
    const outcome =
      frame.status === 'failed'
        ? { status: 'failed' }
        : frame.status === 'stopped'
          ? { status: 'interrupted', interruptedBy: 'stop' }
          : { status: 'done' }
    this.sink.onTool?.({
      phase: 'complete',
      callId,
      title,
      toolName: title,
      activity: { ...outcome, ...(summary ? { summary } : {}), ...(duration !== undefined ? { durationMs: duration } : {}) } as ActivityPatch
    })
    this.forget(callId)
  }

  /**
   * Tools still open when the turn ends are closed so the transcript never shows them running, and
   * never as done: `stop` when the turn was stopped or failed, `no_result` when it settled and this
   * call has no result (the saved row then says so, except for work that was handed off).
   */
  closeTools(reason: Extract<ActivityInterruptedBy, 'stop' | 'no_result'>): void {
    for (const [callId, title] of [...this.tools]) {
      this.sink.onTool?.({
        phase: 'complete',
        callId,
        title,
        toolName: title,
        activity: { status: 'interrupted', interruptedBy: reason, summary: INTERRUPTED_SUMMARY[reason] }
      })
      // Closed: a task frame that names it later is not this turn's to show.
      this.forget(callId)
    }
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}
