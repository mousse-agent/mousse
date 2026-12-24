import type { SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import { providerTaskCommand } from '../../../../shared/backgroundWork'
import type { MovedCommandEvent } from '../../driver'

/** A command that started in the foreground and went on in the background. */
interface Moved {
  callId: string
  command: string
  /** When the agent asked for it (ms). */
  startedAt: number
  /** Its end was reported; `runId` names that end in the result of the turn Claude Code starts for it. */
  end?: { status: string; at: number; runId?: string }
  /** The run whose next request holds the end (`carry`). */
  carrier?: object
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/** Claude Code tells the agent this end by itself. A stopped command goes with the next prompt. */
const tellsItself = (moved: Moved): boolean => moved.end !== undefined && moved.end.status !== 'stopped'

/** The end a turn Claude Code started itself was for, as its result names it. */
const endRunOf = (result: SDKResultMessage): string | undefined => {
  const origin = (result as { origin?: unknown }).origin
  return isRecord(origin) && origin.kind === 'task-notification' && typeof origin.runId === 'string' ? origin.runId : undefined
}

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
  private readonly calls = new Map<string, { command: string; startedAt: number }>()
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(
    /** `taskId`: Claude Code's own name for the command's task. `run`: the run the command moved in, or was told in. */
    private readonly report: (event: MovedCommandEvent, taskId: string, run?: object) => void,
    /** Claude Code runs a turn now: it may still tell the agent. */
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
        if (block.input.run_in_background !== true) this.calls.set(block.id, { command: providerTaskCommand(block.input.command) ?? '', startedAt: Date.now() })
      }
      return
    }
    const calls = message.message.content.flatMap((block) => (block.type === 'tool_result' ? [block.tool_use_id] : []))
    const call = calls.length === 1 ? this.calls.get(calls[0]!) : undefined
    for (const callId of calls) this.calls.delete(callId)
    const result = (message as { tool_use_result?: unknown }).tool_use_result
    if (!isRecord(result) || typeof result.backgroundTaskId !== 'string' || typeof result.backgroundOutputPath !== 'string') return
    // `tool_use_result` belongs to one call: with several results in the message nothing says which.
    if (!call || this.commands.has(result.backgroundTaskId)) return
    this.commands.set(result.backgroundTaskId, { callId: calls[0]!, ...call })
    this.report({ kind: 'moved', taskId: result.backgroundTaskId, callId: calls[0]!, command: call.command, outputFile: result.backgroundOutputPath }, result.backgroundTaskId, run)
  }

  ended(taskId: string, status: string, runId?: string): void {
    const moved = this.commands.get(taskId)
    if (!moved || moved.end) return
    moved.end = { status, at: Date.now(), ...(runId ? { runId } : {}) }
    if (status !== 'stopped') this.arm()
  }

  /**
   * What a reply still waits for: a command that runs and started less than `holdMs` ago, or one whose end Claude Code
   * is about to tell the agent (`endedAt`: when the last of those ended). A stopped one gets no turn, so nothing waits for
   * it. `until`: when a running one is waited for no longer; the wait for an end that nobody tells is over with `untold`.
   */
  awaited(holdMs: number): { command: string; until: number } | { command: string; until?: undefined; endedAt: number } | undefined {
    const now = Date.now()
    const running = [...this.commands.values()].filter((moved) => !moved.end && moved.startedAt + holdMs > now)
    if (running.length) return { command: running[0]!.command, until: Math.max(...running.map((moved) => moved.startedAt + holdMs)) }
    const ended = [...this.commands.values()].filter(tellsItself)
    return ended.length ? { command: ended[0]!.command, endedAt: Math.max(...ended.map((moved) => moved.end!.at)) } : undefined
  }

  /**
   * No turn came for the ends Claude Code has reported. When several commands end while the agent writes, one request holds
   * all of them and its result names one, so the agent may know them; nothing proves it, so Mousse owes them.
   */
  untold(): void {
    this.leave(tellsItself)
  }

  /** The person allowed the call only now: its command starts here. */
  allowed(callId: string): void {
    const call = this.calls.get(callId)
    if (call) call.startedAt = Date.now()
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
    const runId = endRunOf(result)
    if (runId) this.told((moved) => moved.end?.runId === runId, run)
  }

  /** A message cut the turn that told an end: the end stays in the conversation, so `run`'s next request holds it. */
  cut(result: SDKResultMessage, run: object): void {
    const runId = endRunOf(result)
    if (runId) for (const moved of this.commands.values()) if (moved.end?.runId === runId) moved.carrier = run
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
        this.report({ kind: 'told', callId: moved.callId }, taskId, run)
      }
  }

  private leave(which: (moved: Moved) => boolean, stopped = false): void {
    for (const [taskId, moved] of this.commands)
      if (which(moved)) {
        this.commands.delete(taskId)
        this.report({ kind: 'left', callId: moved.callId, ...(stopped && !moved.end ? { stopped: true as const } : {}) }, taskId)
      }
  }

  private arm(): void {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (![...this.commands.values()].some(tellsItself)) return
      if (this.busy()) this.arm()
      else this.untold()
    }, this.deadlineMs)
    this.timer.unref?.()
  }
}
