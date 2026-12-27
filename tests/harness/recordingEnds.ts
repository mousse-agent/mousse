import type { ProviderAdapter } from '../../src/mms/harness/adapter'

/**
 * `adapter`, with the end of each turn it finishes recorded in `provider` at `head(reply)`, as the engine does once a
 * turn is over (`DriverRuntime.commitConversation`): the thread's next turn may resume the session.
 */
export function recordingEnds<A extends Pick<ProviderAdapter, 'startTurn'>>(
  adapter: A,
  provider: { commitConversation(threadId: string, headEntryId: string | null): void },
  head: (reply: string) => string = (reply) => `history+${reply}`
): A {
  const startTurn = adapter.startTurn.bind(adapter)
  adapter.startTurn = async (...turn) => {
    const result = await startTurn(...turn)
    provider.commitConversation(turn[0].threadId, head(result.text))
    return result
  }
  return adapter
}
