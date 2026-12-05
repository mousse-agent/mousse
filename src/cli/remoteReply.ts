import { ROUTED_RUN_WAIT_MAX_MS } from '../shared/bridge/routed'

/** What `runs.wait` answers (`mms/run/runWait.ts`), as far as the command line reads it. */
interface RunWaitAnswer {
  status: 'finished' | 'needs_input' | 'timeout' | 'idle'
  run?: { runId: string; status: string; error?: string }
  resultText?: string
  resultChars?: number
}

export interface RemoteReply {
  /** The run's final reply, at most 4,000 characters of it. */
  text?: string
  /** Set when `text` is only the reply's start: the length that computer kept of it (at most 8,000 characters). */
  fullChars?: number
  /** Why the run did not complete: its error, or how it ended. */
  error?: string
  /** The computer runs a Mousse without `runs.wait`: the message was sent, but its reply cannot be waited for from here. */
  outdated?: { name: string }
}

export interface RemoteReplyClient {
  request<T>(method: string, params?: unknown): Promise<T>
}

/**
 * Waits for a run of a thread on another computer to end and returns its final reply. The command line sends a message
 * there and the owner answers once the turn is admitted; the turn's reply is then waited for there (`runs.wait`, at most
 * 40 seconds per call, asked again until it ends). While the run waits on a person there, `note` is told once and the
 * wait goes on. A Stop (Ctrl+C) stops the turn there, and the wait ends with how it ended.
 */
export async function waitForRemoteReply(
  client: RemoteReplyClient,
  threadId: string,
  runId: string,
  io: { note(text: string): void; pauseMs?: number }
): Promise<RemoteReply> {
  let noted = false
  for (;;) {
    let answer: RunWaitAnswer
    try {
      answer = await client.request<RunWaitAnswer>('runs.wait', { threadId, runId, timeoutMs: ROUTED_RUN_WAIT_MAX_MS })
    } catch (error) {
      const failure = error as { code?: unknown; details?: { name?: unknown } }
      if (failure?.code === 'computer_outdated')
        return { outdated: { name: typeof failure.details?.name === 'string' ? failure.details.name : 'the other computer' } }
      throw error
    }
    if (answer.status === 'finished') {
      const reply: RemoteReply = {}
      if (answer.resultText) reply.text = answer.resultText
      if (answer.resultChars !== undefined && answer.resultChars > (answer.resultText?.length ?? 0)) reply.fullChars = answer.resultChars
      if (answer.run && answer.run.status !== 'completed') reply.error = answer.run.error ?? `The run ended ${answer.run.status}.`
      return reply
    }
    if (answer.status === 'idle') return {}
    if (answer.status === 'needs_input') {
      if (!noted) {
        noted = true
        io.note(`The thread is waiting for an answer. Answer it in Mousse, or an approval with mousse-cli approvals list --thread ${threadId}.`)
      }
      // It answers at once while it waits on a person: ask again after a pause.
      await new Promise((resolve) => setTimeout(resolve, io.pauseMs ?? 3_000))
    }
  }
}
