import { expect, it } from 'vitest'
import { parseEnvelope } from '../../../../src/mms/protocol/validators'

it('bounds and allowlists the connection lane independently of ordinary event envelopes', () => {
  const valid = {
    kind: 'connection_event',
    type: 'bridge.hub.thread',
    profileId: 'profile',
    profileEpoch: 1,
    data: {}
  }
  expect(parseEnvelope(valid)?.kind).toBe('connection_event')
  for (const value of [
    { ...valid, type: 'providers.changed' },
    { ...valid, sequence: 1 },
    { ...valid, profileEpoch: 0 },
    { ...valid, data: 'x'.repeat(65 * 1024) }
  ])
    expect(parseEnvelope(value)).toBeNull()
})
