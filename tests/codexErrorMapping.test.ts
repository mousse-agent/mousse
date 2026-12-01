import { describe, expect, it } from 'vitest'
import { harnessAppError } from '../src/shared/harness/types'
import { CodexTurnFailure } from '../src/mms/harness/vendors/codex/CodexProviderService'
import type { TurnError } from '../src/mms/harness/vendors/codex/protocol'
import { codexHarnessError, codexProviderError } from '../src/mms/harness/drivers/codex/adapter'
import { appLimitError } from '../src/mms/orchestrator/providerErrors'

const failure = (error: Partial<TurnError>) => new CodexTurnFailure(error.message ?? 'failed', { message: 'failed', ...error })
/** How Codex 0.162.1 reports an HTTP failure (recorded by `codexManagedWire.test.ts`). */
const http = (httpStatusCode: number) => ({ httpConnectionFailed: { httpStatusCode } })

describe('codexHarnessError (managed Codex)', () => {
  it.each([
    ['usage limit kind', { codexErrorInfo: 'usageLimitExceeded' }, 'rate_limited'],
    ['HTTP 429', { codexErrorInfo: { responseStreamFailed: { httpStatusCode: 429 } } }, 'rate_limited'],
    ['unauthorized kind', { codexErrorInfo: 'unauthorized' }, 'auth_expired'],
    ['HTTP 401', { codexErrorInfo: { other: { httpStatusCode: 401 } } }, 'auth_expired'],
    ['HTTP 401 as Codex reports it', { codexErrorInfo: http(401) }, 'auth_expired'],
    ['overloaded kind', { codexErrorInfo: 'serverOverloaded' }, 'service_unavailable'],
    ['HTTP 503', { codexErrorInfo: { responseStreamFailed: { httpStatusCode: 503 } } }, 'provider_api_error'],
    ['HTTP 503 as Codex reports it', { codexErrorInfo: http(503) }, 'provider_api_error'],
    ['HTTP 403 (not eligible, unsupported capability)', { codexErrorInfo: http(403) }, 'provider_api_error'],
    ['bad request kind', { codexErrorInfo: 'badRequest' }, 'unsupported'],
    ['HTTP 400', { codexErrorInfo: http(400) }, 'provider_api_error'],
    ['a stream that failed after deltas', { codexErrorInfo: 'other' }, 'protocol'],
    ['the token helper failed', { codexErrorInfo: 'other', message: 'provider auth command `node` exited with status exit code: 1: Sign in again.' }, 'auth_expired'],
    ['anything else', { codexErrorInfo: 'internalServerError' }, 'protocol']
  ] as const)('%s', (_name, error, code) => {
    expect(codexHarnessError(failure(error as Partial<TurnError>), 'codex-2')).toMatchObject({ code })
  })

  it('marks service_unavailable retryable and not_eligible as denied', () => {
    expect(harnessAppError({ code: 'service_unavailable', message: 'x' }).errorInfo).toMatchObject({ category: 'unavailable', retryable: true })
    expect(harnessAppError({ code: 'not_eligible', message: 'x' }).errorInfo).toMatchObject({ category: 'denied', retryable: false })
  })

  it('never reads an upstream code from text', () => {
    const inText = failure({ additionalDetails: JSON.stringify({ error: { code: 'subscription_sharing_not_eligible' } }) })
    expect(codexHarnessError(inText)).toMatchObject({ code: 'protocol' })
  })

  it('shows the provider\'s status and message for a refusal, as Codex reports it', () => {
    const forbidden = failure({ message: 'unexpected status 403 Forbidden: This plan cannot use ChatGPT sign-in for this app., url: https://chatgpt.com/backend-api/codex/responses', codexErrorInfo: http(403) })
    expect(codexHarnessError(forbidden, 'codex-2')).toMatchObject({ code: 'provider_api_error', message: '403 · This plan cannot use ChatGPT sign-in for this app.', errorInfo: { category: 'denied', retryable: false } })
    const busy = failure({ message: 'unexpected status 503 Service Unavailable: The service is overloaded., url: https://chatgpt.com/backend-api/codex/responses', codexErrorInfo: http(503) })
    // A busy server stays one to try again.
    expect(codexHarnessError(busy)).toMatchObject({ message: '503 · The service is overloaded.', errorInfo: { category: 'unavailable', retryable: true } })
  })

  it('shows a refusal Codex reports as OpenAI\'s error envelope with no status of its own as the provider\'s status and message', () => {
    // Recorded from Codex 0.162.1 (a `/v1/responses` 400 with a bare "Bad Request" body, issue #1999).
    const envelope = (status: number, message: string) => JSON.stringify({ error: { message, type: null, code: null, param: null }, status }, null, 2)
    const badRequest = failure({ message: envelope(400, 'Bad Request'), codexErrorInfo: 'other' })
    expect(codexHarnessError(badRequest, 'codex-2')).toMatchObject({ code: 'provider_api_error', message: '400 · Bad Request', errorInfo: { category: 'invalid', retryable: false }, details: { provider: 'codex', status: 400 } })
    const busy = failure({ message: envelope(503, 'Upstream busy'), codexErrorInfo: 'other' })
    expect(codexHarnessError(busy)).toMatchObject({ message: '503 · Upstream busy', errorInfo: { category: 'unavailable', retryable: true } })
    // A JSON message without a status is still Codex's own error.
    expect(codexHarnessError(failure({ message: JSON.stringify({ error: { message: 'stream ended' } }), codexErrorInfo: 'other' }))).toMatchObject({ code: 'protocol' })
  })

  it('leaves a context overflow and other errors unchanged', () => {
    const overflow = failure({ codexErrorInfo: 'contextWindowExceeded', message: 'context window exceeded' })
    expect(codexHarnessError(overflow)).toBe(overflow)
    const plain = new Error('Codex app-server exited')
    expect(codexHarnessError(plain)).toBe(plain)
    // The service's app limit reaches the transcript as it is, not as a plan limit.
    const appLimit = appLimitError('codex', failure({ codexErrorInfo: 'other' }))
    expect(codexHarnessError(appLimit, 'codex-2')).toBe(appLimit)
  })

  it('maps OpenAI capacity refusals (turn_rate_limit_exceeded) as non-retryable rate_limited, not a ChatGPT plan limit', () => {
    const httpCapacity = failure({ message: 'unexpected status 429 Too Many Requests: {"error":{"type":"turn_rate_limit_exceeded","message":"Codex is at capacity, please try again later"}}', codexErrorInfo: http(429) })
    expect(codexHarnessError(httpCapacity, 'codex-2')).toMatchObject({
      code: 'provider_rate_limited',
      message: '429 · Codex is at capacity, please try again later',
      errorInfo: { category: 'unavailable', retryable: false }
    })
    const sseCapacity = failure({ message: 'stream disconnected before completion: Codex is at capacity, please try again later', codexErrorInfo: 'other' })
    expect(codexHarnessError(sseCapacity, 'codex-2')).toMatchObject({
      code: 'provider_rate_limited',
      message: 'stream disconnected before completion: Codex is at capacity, please try again later',
      errorInfo: { category: 'unavailable', retryable: false }
    })
  })
})

describe('codexProviderError (any Codex)', () => {
  it('a provider 400 with a JSON body shows its status and message', () => {
    const error = codexProviderError(failure({ message: 'unexpected status 400 Bad Request: {"error":{"message":"Unsupported parameter: \'reasoning.summary\'","type":"invalid_request_error"}}, url: http://127.0.0.1:9841/v1/responses, request id: req_9', codexErrorInfo: http(400) }))
    expect(error).toMatchObject({ code: 'provider_api_error', message: "400 · Unsupported parameter: 'reasoning.summary'", errorInfo: { category: 'invalid', retryable: false }, details: { provider: 'codex', status: 400 } })
  })

  it('reads the status from the text when codexErrorInfo names none', () => {
    expect(codexProviderError(failure({ message: 'unexpected status 404 Not Found: model gpt-x does not exist', codexErrorInfo: null }))).toMatchObject({ message: '404 · model gpt-x does not exist' })
  })

  it('removes credentials and cuts a long message', () => {
    const error = codexProviderError(failure({ message: `unexpected status 401 Unauthorized: Incorrect API key provided: sk-proj-abcdefghijklmnop1234. ${'x'.repeat(900)}`, codexErrorInfo: http(401) }))!
    expect(error.message.startsWith('401 · Incorrect API key provided: [redacted]. x')).toBe(true)
    expect(error.message).not.toContain('sk-proj')
    expect(error.message.length).toBeLessThanOrEqual(506)
  })

  it('a refused or dropped connection with no status is the provider being unreachable, with what Codex said', () => {
    for (const codexErrorInfo of [{ httpConnectionFailed: { httpStatusCode: null } }, { responseStreamDisconnected: { httpStatusCode: null } }]) {
      const error = codexProviderError(failure({ message: 'error sending request for url (http://127.0.0.1:9841/v1/responses): Connection refused (os error 61)', codexErrorInfo } as Partial<TurnError>))
      expect(error).toMatchObject({ code: 'provider_unavailable', errorInfo: { category: 'unavailable', retryable: true }, details: { provider: 'codex' } })
      expect(error?.message).toContain('Connection refused')
    }
  })

  it('is undefined without an error status, and for a context overflow', () => {
    expect(codexProviderError(failure({ message: 'Upstream overloaded', codexErrorInfo: null }))).toBeUndefined()
    expect(codexProviderError(failure({ message: 'unexpected status 400 Bad Request: context window exceeded', codexErrorInfo: 'contextWindowExceeded' }))).toBeUndefined()
  })

  it('marks proxy 503 auth_unavailable / no auth available as non-retryable and maps SSE capacity refusals clearly', () => {
    // Recorded from codex-cli 0.172.0 against a local proxy returning 503 auth_unavailable.
    const noAuth = codexProviderError(failure({
      message: 'unexpected status 503 Service Unavailable: no auth available, url: http://127.0.0.1:8317/v1/responses',
      codexErrorInfo: http(503)
    }))
    expect(noAuth).toMatchObject({
      code: 'provider_api_error',
      message: '503 · no auth available',
      errorInfo: { category: 'unavailable', retryable: false },
      details: { provider: 'codex', status: 503 }
    })
    const rawCode = codexProviderError(failure({
      message: 'unexpected status 503 Service Unavailable: {"error":{"code":"auth_unavailable","message":"all accounts on cooldown"}}, url: http://127.0.0.1:8317/v1/responses',
      codexErrorInfo: http(503)
    }))
    expect(rawCode).toMatchObject({
      code: 'provider_api_error',
      message: '503 · all accounts on cooldown',
      errorInfo: { category: 'unavailable', retryable: false }
    })
    // Recorded from codex-cli 0.172.0 on SSE response.failed turn_rate_limit_exceeded.
    const sseCapacity = codexProviderError(failure({
      message: 'stream disconnected before completion: Codex is at capacity, please try again later',
      codexErrorInfo: 'other'
    }))
    expect(sseCapacity).toMatchObject({
      code: 'provider_rate_limited',
      message: 'stream disconnected before completion: Codex is at capacity, please try again later',
      errorInfo: { category: 'unavailable', retryable: false }
    })
    const detailCapacity = codexProviderError(failure({
      message: 'stream disconnected before completion',
      additionalDetails: JSON.stringify({ error: { type: 'turn_rate_limit_exceeded', message: 'Codex is at capacity, please try again later' } }),
      codexErrorInfo: 'other'
    }))
    expect(detailCapacity).toMatchObject({
      code: 'provider_rate_limited',
      message: 'Codex is at capacity, please try again later',
      errorInfo: { category: 'unavailable', retryable: false }
    })
  })
})
