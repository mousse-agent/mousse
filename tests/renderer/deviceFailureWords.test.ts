import { afterEach, expect, it, vi } from 'vitest'
import { errorText } from '../../src/renderer/components/devices/useDaemonCall'
import { NET_ERRORS } from '../../src/shared/net/errors'

afterEach(() => void vi.restoreAllMocks())

it('never shows a person a code: a failure without words becomes a sentence, and the code goes to the log', () => {
  const logged = vi.spyOn(console, 'warn').mockImplementation(() => {})
  for (const code of [...Object.keys(NET_ERRORS), 'pairing_failed', 'no_grant', 'helper-exit.1'])
    for (const cause of [{ code, message: code }, new Error(code), code])
      expect(errorText(cause), code).toBe('That didn’t work. Try again.')
  expect(errorText({})).toBe('That didn’t work. Try again.')
  expect(logged.mock.calls.flat()).toContain('pairing_failed')
  expect(errorText(new Error('studio needs a Mousse update.'))).toBe('studio needs a Mousse update.')
})

it('words every networking failure for a person, not for a log', () => {
  for (const [code, { message }] of Object.entries(NET_ERRORS)) {
    expect(errorText({ code, message }), code).toBe(message)
    expect(message, code).toMatch(/^[A-Z].* .*\.$/)
    // Only an agent or the CLI names a computer by its id, and its message says how to find one.
    if (code === 'unknown_computer') continue
    expect(message, code).not.toMatch(/\b(peer|delegation|malformed|enrolled|roster|route|payload|signature|snapshot|stream|authority|protocol|bridge|mousse net|net init)\b/i)
  }
})
