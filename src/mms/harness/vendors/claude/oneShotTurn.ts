import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { echoedIds, isTaskOrigin, lifecycleOf, mainTurnModelOutput } from './liveSession'

/** A resumed Claude process can run a task notification before it answers the prompt we sent it. */
export class OneShotTurnOutput {
  private root: 'unknown' | 'current' | 'other' = 'unknown'
  private pending: SDKMessage[] = []
  /**
   * Nothing more answers the prompt, so the process may lose its input (`promptUntil`): its own result came, or Claude
   * Code said it is over.
   */
  settled = false
  /** A turn ended and no other has begun: a prompt still unanswered now may never have been taken. */
  idle = false

  constructor(private readonly promptId: string, private readonly resumed: boolean) {}

  /**
   * At Stop there may be no result to identify legacy frames. A model frame still buffered after the drain
   * is evidence the prompt was read. An identifiable foreign turn clears its own frames before this check.
   */
  get bufferedModelOutput(): boolean {
    return this.pending.some(mainTurnModelOutput)
  }

  /** Process notices still reach the caller. Only frames of the prompt can supply its answer or its result. */
  take(message: SDKMessage): SDKMessage[] {
    const lifecycle = lifecycleOf(message)
    if (message.type === 'result') this.idle = true
    else if (lifecycle?.state === 'started' || (message.type === 'system' && message.subtype === 'init') || mainTurnModelOutput(message)) this.idle = false
    if (lifecycle) {
      if (lifecycle.id !== this.promptId) {
        if (lifecycle.state === 'started' && this.root !== 'current') {
          this.root = 'other'
          this.pending = []
        }
        return []
      }
      if (lifecycle.state === 'started') {
        this.root = 'current'
        this.pending = []
      } else if (lifecycle.state === 'completed' || lifecycle.state === 'cancelled') this.settled = true
      return [message]
    }

    const result = message.type === 'result'
    const ids = echoedIds(message)
    if (ids.length > 0) {
      const owned = ids.includes(this.promptId)
      if (owned) {
        this.root = result ? 'unknown' : 'current'
        if (result) this.settled = true
        const pending = this.pending
        this.pending = []
        // The matching result can identify a legacy stream whose earlier frames did not carry an ID.
        return result ? [...pending, message] : [message]
      }
      if (!result || this.root !== 'current') this.root = result ? 'unknown' : 'other'
      this.pending = []
      return []
    }

    if (isTaskOrigin(message) || (message as { resume_reason?: unknown }).resume_reason) {
      if (!result || this.root !== 'current') this.root = result ? 'unknown' : 'other'
      this.pending = []
      return []
    }

    if (message.type === 'system' || message.type === 'rate_limit_event') return [message]
    if (this.root === 'other') {
      if (result) this.root = 'unknown'
      return []
    }
    if (result) {
      const pending = this.pending
      this.pending = []
      if (message.subtype === 'success' && !message.is_error && message.num_turns === 0 && !message.result?.trim() && this.root !== 'current') return []
      this.settled = true
      this.root = 'unknown'
      return [...pending, message]
    }

    if (this.resumed && this.root === 'unknown') {
      this.pending.push(message)
      return []
    }
    return [message]
  }
}
