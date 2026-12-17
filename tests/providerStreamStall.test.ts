import { describe, expect, it } from 'vitest'
import type {
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream
} from '@earendil-works/pi-ai'
import { assertAssistantResponseSucceeded, consumeAssistantStream } from '../src/mms/harness/drivers/pi/stream'

const resultMessage: AssistantMessage = {
  role: 'assistant',
  content: [{ type: 'text', text: 'done' }],
  api: 'openai-responses',
  provider: 'xai',
  model: 'grok-4.5',
  usage: {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  },
  stopReason: 'stop',
  timestamp: Date.now()
}

function streamFromNext(
  next: () => Promise<IteratorResult<AssistantMessageEvent>>
): AssistantMessageEventStream {
  return {
    [Symbol.asyncIterator]: () => ({ next }),
    result: async () => resultMessage
  } as unknown as AssistantMessageEventStream
}

describe('provider stream inactivity protection', () => {
  it('turns provider error messages into thrown failures before they can be accepted', () => {
    const failed: AssistantMessage = {
      ...resultMessage,
      content: [],
      stopReason: 'error',
      errorMessage:
        'Codex error: An error occurred while processing your request. You can retry your request. Please include the request ID request-123.'
    }
    expect(() => assertAssistantResponseSucceeded(failed)).toThrow(/temporarily unavailable/)
    try { assertAssistantResponseSucceeded(failed) } catch (error) {
      expect(error).toMatchObject({ code: 'provider_unavailable', errorInfo: { retryable: true } })
    }
    expect(() =>
      assertAssistantResponseSucceeded({ ...failed, stopReason: 'aborted' })
    ).not.toThrow()
  })

  it('aborts immediately even when the provider iterator never settles', async () => {
    const abort = new AbortController()
    const stream = streamFromNext(() => new Promise(() => {}))
    const pending = consumeAssistantStream(stream, {}, {
      inactivityTimeoutMs: 10_000,
      signal: abort.signal
    })

    abort.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })
})
