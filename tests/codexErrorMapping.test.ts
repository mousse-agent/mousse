import { describe, expect, it } from 'vitest'
import { CodexTurnFailure } from '../src/mms/harness/vendors/codex/CodexProviderService'
import type { TurnError } from '../src/mms/harness/vendors/codex/protocol'
import { codexProviderError } from '../src/mms/harness/drivers/codex/adapter'

const failure = (error: Partial<TurnError>) => new CodexTurnFailure(error.message ?? 'failed', { message: 'failed', ...error })
/** How Codex 0.162.1 reports an HTTP failure (recorded by `codexManagedWire.test.ts`). */
const http = (httpStatusCode: number) => ({ httpConnectionFailed: { httpStatusCode } })

describe('codexProviderError (any Codex)', () => {
  it('removes credentials and cuts a long message', () => {
    const error = codexProviderError(failure({ message: `unexpected status 401 Unauthorized: Incorrect API key provided: sk-proj-abcdefghijklmnop1234. ${'x'.repeat(900)}`, codexErrorInfo: http(401) }))!
    expect(error.message.startsWith('401 · Incorrect API key provided: [redacted]. x')).toBe(true)
    expect(error.message).not.toContain('sk-proj')
    expect(error.message.length).toBeLessThanOrEqual(506)
  })
})
