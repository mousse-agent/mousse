import { describe, expect, it } from 'vitest'
import { toSafeExternalUrl } from '../src/main/safeExternalUrl'

describe('toSafeExternalUrl', () => {
  it.each([
    'file:///C:/Windows/System32/calc.exe',
    'javascript:alert(1)',
    'ms-msdt:/id',
    'mousse://pair?x=1',
    'data:text/html,hi',
    'not a url',
    '',
    undefined,
    42
  ])('rejects %s', (input) => {
    expect(toSafeExternalUrl(input)).toBeNull()
  })
})
