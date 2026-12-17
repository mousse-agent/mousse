import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseAccount, parseDeviceCode } from '../src/mms/git/GitHubAccount'

// gh's output below is hand-authored from gh's own source (pkg/cmd/auth/status and internal/authflow): it proves
// Mousse's side only. No test signs in to a real account.
const STATUS_NEW = 'github.com\n  ✓ Logged in to github.com account octo-cat (keyring)\n  - Active account: true\n'
const STATUS_OLD = 'github.com\n  ✓ Logged in to github.com as octo-cat (oauth_token)\n'
const DEVICE = '! First copy your one-time code: AB12-CD34\nOpen this URL to continue in your web browser: https://github.com/login/device\n'

afterEach(() => {
  vi.useRealTimers()
})

describe('what gh prints', () => {
  it.each([
    [STATUS_NEW, 'octo-cat'],
    [STATUS_OLD, 'octo-cat'],
    ['github.com\n  X Failed to log in to github.com account octo-cat (keyring)', undefined]
  ])('account in %j', (text, expected) => {
    expect(parseAccount(text)).toBe(expected)
  })

  it('reads the code and address of a web sign-in, with or without colour', () => {
    expect(parseDeviceCode(DEVICE)).toEqual({ code: 'AB12-CD34', url: 'https://github.com/login/device' })
    expect(parseDeviceCode('\u001b[0;33m!\u001b[0m First copy your one-time code: \u001b[1mWXYZ-0001\u001b[0m')).toEqual({ code: 'WXYZ-0001' })
    expect(parseDeviceCode('- Waiting for authentication...')).toEqual({})
  })
})
