import { describe, expect, it } from 'vitest'
import { startErrorCode, startErrorMessage } from '../src/renderer/components/startFromPullRequestLogic'

describe('start errors', () => {
  it('reads the daemon\'s code and the first line of its message', () => {
    const refused = { code: 'pull_request_thread_exists', message: 'Error invoking remote method \'x\': "PR #7" already works on pull request #7.\nmore' }
    expect(startErrorCode(refused)).toBe('pull_request_thread_exists')
    expect(startErrorMessage(refused)).toBe('"PR #7" already works on pull request #7.')
    expect(startErrorCode(new Error('plain'))).toBeNull()
    expect(startErrorMessage({})).toBe('The thread could not be started.')
  })
})
