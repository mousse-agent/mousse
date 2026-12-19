import { describe, expect, it } from 'vitest'
import { validateRemoteParams } from '../../../../src/mms/bridge/remote/dto'

describe('remote usage.history', () => {
  it('takes a range, and optionally a time zone and a provider, and nothing else', () => {
    expect(() => validateRemoteParams('usage.history', { range: '30d' })).not.toThrow()
    expect(() => validateRemoteParams('usage.history', { range: '24h', timeZone: 'Europe/London', agent: 'codex' })).not.toThrow()
    expect(() => validateRemoteParams('usage.history', { range: '24h', agent: 'antigravity' })).not.toThrow()
    for (const bad of [{}, { range: '1y' }, { range: '7d', agent: 'cursor' }, { range: '7d', timeZone: '' }, { range: '7d', path: '/etc' }, { range: '7d', refresh: true }])
      expect(() => validateRemoteParams('usage.history', bad)).toThrow()
  })
})
