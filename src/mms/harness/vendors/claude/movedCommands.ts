import type { SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import { providerTaskCommand } from '../../../../shared/backgroundWork'
import type { MovedCommandEvent } from '../../driver'

/** A command that started in the foreground and went on in the background. */
interface Moved {
  callId: string
  /** Its end was reported; `runId` names that end in the result of the turn Claude Code starts for it. */
  end?: { status: string; runId?: string }
  /** The run whose next request holds the end (`carry`). */
  carrier?: object
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/**
 * The commands of one Claude process that were moved to the background while the agent waited for them, whoever moved
 * them (Claude Code does it itself at a command's time limit), until the agent was told how each ended.
 *
 * Claude Code tells it (measured on 2.1.357): it adds an end to the turn's next request after a tool result; one that
 * comes later gets a turn of its own, whose result names the end's run; a command that was stopped gets no turn, and goes
 * in with the next prompt. Told counts only once the model answers that request. Everything else (the process ended, a
 * cancel dropped the notice, no turn came for it) is handed to Mousse (`left`), which tells the agent with its next
 * prompt. So an agent may be told twice, and never not at all.
 */
export class MovedCommandTracker {
  private readonly commands = new Map<string, Moved>()
  /** The main turn's foreground commands without a result yet, by call id. Never cut short: a lost one is never told. */
  private readonly calls = new Map<string, string>()
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(
    /** `run`: the run the command moved in, or was told in. */
    private readonly report: (event: MovedCommandEvent, run?: object) => void,
    /** A turn runs on the process now: it may still tell the agent. */
    private readonly busy: () => boolean,
    /** How long Claude Code may take to start its own turn for an end. */
    private readonly deadlineMs: number
  ) {}

  /** A main-turn call of `run`, and its result: the command it answers went on in the background, unless it was started there. */
  observe(message: SDKMessage, run?: object): void {
    if ((message.type !== 'user' && message.type !== 'assistant') || message.parent_tool_use_id != null) return
    if (!Array.isArray(message.message.content)) return
    if (message.type === 'assistant') {
      for (const block of message.message.content) {
        if (block.type !== 'tool_use' || !isRecord(block.input) || typeof block.input.command !== 'string') continue
        if (block.input.run_in_background !== true) this.calls.set(block.id, providerTaskCommand(block.input.command) ?? '')
      }
      return
    }
    const calls = message.message.content.flatMap((block) => (block.type === 'tool_result' ? [block.tool_use_id] : []))
    const command = calls.length === 1 ? this.calls.get(calls[0]!) : undefined
    for (const callId of calls) this.calls.delete(callId)
    const result = (message as { tool_use_result?: unknown }).tool_use_result
    if (!isRecord(result) || typeof result.backgroundTaskId !== 'string' || typeof result.backgroundOutputPath !== 'string') return
    // `tool_use_result` belongs to one call: with several results in the message nothing says which.
    if (command === undefined || this.commands.has(result.backgroundTaskId)) return
    this.commands.set(result.backgroundTaskId, { callId: calls[0]! })
    this.report({ kind: 'moved', taskId: result.backgroundTaskId, callId: calls[0]!, command, outputFile: result.backgroundOutputPath }, run)
  }

  ended(taskId: string, status: string, runId?: string): void {
    const moved = this.commands.get(taskId)
    if (!moved || moved.end) return
    moved.end = { status, ...(runId ? { runId } : {}) }
    if (status !== 'stopped') this.arm()
  }

  /** `run`'s next request holds every end that came so far; `only: 'stopped'` for a prompt, which brings just those. */
  carry(run: object, only?: 'stopped'): void {
    for (const moved of this.commands.values())
      if (moved.end && !moved.carrier && (!only || moved.end.status === 'stopped')) moved.carrier = run
  }

  /** The model started to answer `run`'s request. */
  answered(run: object): void {
    this.told((moved) => moved.carrier === run, run)
  }

  /** `run` was cancelled: whether its last request went out is unknown, so the ends it held are not told. */
  dropped(run: object): void {
    for (const moved of this.commands.values()) if (moved.carrier === run) moved.carrier = undefined
  }

  /** A turn Claude Code started for an end finished, in `run`: its result names that end's run, and the model answered. */
  turnEnded(result: SDKResultMessage, run?: object): void {
    // A turn is over only once its calls have their results: one left here never gets any.
    this.calls.clear()
    if (result.subtype !== 'success' || result.is_error || !(result.num_turns > 0)) return
    const origin = (result as { origin?: unknown }).origin
    const runId = isRecord(origin) && origin.kind === 'task-notification' ? origin.runId : undefined
    if (typeof runId === 'string') this.told((moved) => moved.end?.runId === runId, run)
  }

  /** A cancel dropped every notice Claude Code still had queued. */
  noticesLost(): void {
    this.leave((moved) => moved.end !== undefined)
  }

  /** The process ended. `closed`: on purpose, which stops the commands it ran; one that died may have left them running. */
  processEnded(closed: boolean): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.leave(() => true, closed)
  }

  private told(which: (moved: Moved) => boolean, run?: object): void {
    for (const [taskId, moved] of this.commands)
      if (which(moved)) {
        this.commands.delete(taskId)
        this.report({ kind: 'told', callId: moved.callId }, run)
      }
  }

  private leave(which: (moved: Moved) => boolean, stopped = false): void {
    for (const [taskId, moved] of this.commands)
      if (which(moved)) {
        this.commands.delete(taskId)
        this.report({ kind: 'left', callId: moved.callId, ...(stopped && !moved.end ? { stopped: true as const } : {}) })
      }
  }

  private arm(): void {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      const waits = (moved: Moved): boolean => moved.end !== undefined && moved.end.status !== 'stopped'
      if (![...this.commands.values()].some(waits)) return
      if (this.busy()) this.arm()
      else this.leave(waits)
    }, this.deadlineMs)
    this.timer.unref?.()
  }
}
