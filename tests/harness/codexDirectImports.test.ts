import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const assistantReply = (text: string): AssistantMessage => ({
  role: 'assistant',
  api: 'openai-responses',
  provider: 'openai',
  model: 'gpt-6-luna',
  content: [{ type: 'text', text }],
  stopReason: 'stop',
  timestamp: 0,
  usage: {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  }
})

function fakeStream(reply: string) {
  return vi.fn(() => {
    const stream = createAssistantMessageEventStream()
    queueMicrotask(() => {
      const message = assistantReply(reply)
      stream.push({ type: 'done', reason: 'stop', message })
      stream.end(message)
    })
    return stream
  })
}

describe('codex directOneShot deferred transport imports', () => {
  let codexLoads = 0
  let responsesLoads = 0
  let codexStream = fakeStream('codex reply')
  let responsesStream = fakeStream('responses reply')
  let releaseResponsesLoad: (() => void) | undefined

  beforeEach(() => {
    vi.resetModules()
    codexLoads = 0
    responsesLoads = 0
    codexStream = fakeStream('codex reply')
    responsesStream = fakeStream('responses reply')
    releaseResponsesLoad = undefined

    vi.doMock('@earendil-works/pi-ai/api/openai-codex-responses', () => {
      codexLoads++
      return { stream: codexStream }
    })
    vi.doMock('@earendil-works/pi-ai/api/openai-responses', async () => {
      responsesLoads++
      if (releaseResponsesLoad) {
        await new Promise<void>((resolve) => {
          const prev = releaseResponsesLoad!
          releaseResponsesLoad = () => {
            prev()
            resolve()
          }
        })
      }
      return { stream: responsesStream }
    })
  })

  afterEach(() => {
    vi.doUnmock('@earendil-works/pi-ai/api/openai-codex-responses')
    vi.doUnmock('@earendil-works/pi-ai/api/openai-responses')
    vi.resetModules()
  })

  it('loads neither transport when directOneShot is imported at idle or when signal is pre-aborted', async () => {
    const { runCodexDirectOneShot, runCodexResponsesOneShot } = await import(
      '../../src/mms/harness/vendors/codex/directOneShot'
    )
    expect(codexLoads).toBe(0)
    expect(responsesLoads).toBe(0)

    const aborted = new AbortController()
    aborted.abort(new Error('cancelled'))
    const sending = vi.fn()
    const events = { activity: vi.fn(), text: vi.fn(), sending }

    await expect(
      runCodexDirectOneShot(
        { model: 'gpt-6-luna', token: 'tok', system: 'sys', prompt: 'hi', events },
        aborted.signal
      )
    ).rejects.toThrow('cancelled')
    await expect(
      runCodexResponsesOneShot(
        { model: 'gpt-6-luna', token: 'tok', baseUrl: 'https://api.openai.com/v1', system: 'sys', prompt: 'hi', events },
        aborted.signal
      )
    ).rejects.toThrow('cancelled')

    expect(codexLoads).toBe(0)
    expect(responsesLoads).toBe(0)
    expect(sending).not.toHaveBeenCalled()
  })

  it('loads only openai-codex-responses on runCodexDirectOneShot', async () => {
    const { runCodexDirectOneShot } = await import('../../src/mms/harness/vendors/codex/directOneShot')
    const events = { activity: vi.fn(), text: vi.fn(), sending: vi.fn() }
    const result = await runCodexDirectOneShot(
      { model: 'gpt-6-luna', token: 'tok', system: 'sys', prompt: 'hi', events },
      new AbortController().signal
    )
    expect(result).toEqual({ text: 'codex reply' })
    expect(codexLoads).toBe(1)
    expect(responsesLoads).toBe(0)
    expect(codexStream).toHaveBeenCalledTimes(1)
  })

  it('loads only openai-responses on runCodexResponsesOneShot', async () => {
    const { runCodexResponsesOneShot } = await import('../../src/mms/harness/vendors/codex/directOneShot')
    const events = { activity: vi.fn(), text: vi.fn(), sending: vi.fn() }
    const result = await runCodexResponsesOneShot(
      { model: 'gpt-6-luna', token: 'tok', baseUrl: 'https://api.openai.com/v1', system: 'sys', prompt: 'hi', events },
      new AbortController().signal
    )
    expect(result).toEqual({ text: 'responses reply' })
    expect(responsesLoads).toBe(1)
    expect(codexLoads).toBe(0)
    expect(responsesStream).toHaveBeenCalledTimes(1)
  })

  it('loads neither transport when a custom send function is injected', async () => {
    const { runCodexDirectOneShot, runCodexResponsesOneShot } = await import(
      '../../src/mms/harness/vendors/codex/directOneShot'
    )
    const events = { activity: vi.fn(), text: vi.fn(), sending: vi.fn() }
    const customDirect = fakeStream('injected direct')
    const customResponses = fakeStream('injected responses')

    expect(
      await runCodexDirectOneShot(
        { model: 'gpt-6-luna', token: 'tok', system: 'sys', prompt: 'hi', events },
        new AbortController().signal,
        customDirect as never
      )
    ).toEqual({ text: 'injected direct' })
    expect(
      await runCodexResponsesOneShot(
        { model: 'gpt-6-luna', token: 'tok', baseUrl: 'https://api.openai.com/v1', system: 'sys', prompt: 'hi', events },
        new AbortController().signal,
        customResponses as never
      )
    ).toEqual({ text: 'injected responses' })
    expect(codexLoads).toBe(0)
    expect(responsesLoads).toBe(0)
  })

  it('aborts after dynamic import resolves without calling sending or transport', async () => {
    releaseResponsesLoad = () => undefined
    const { runCodexResponsesOneShot } = await import('../../src/mms/harness/vendors/codex/directOneShot')
    const controller = new AbortController()
    const sending = vi.fn()
    const events = { activity: vi.fn(), text: vi.fn(), sending }

    const pending = runCodexResponsesOneShot(
      { model: 'gpt-6-luna', token: 'tok', baseUrl: 'https://api.openai.com/v1', system: 'sys', prompt: 'hi', events },
      controller.signal
    )
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(responsesLoads).toBe(1)
    controller.abort(new Error('aborted during load'))
    releaseResponsesLoad!()

    await expect(pending).rejects.toThrow('aborted during load')
    expect(sending).not.toHaveBeenCalled()
    expect(responsesStream).not.toHaveBeenCalled()
  })
})
