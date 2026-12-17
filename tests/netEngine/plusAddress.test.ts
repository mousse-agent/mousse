import { describe, expect, it } from 'vitest'
import { DEFAULT_PLUS_URL, PLUS_URL_VARIABLE, plusUrl } from '../../src/mms/netEngine/plusAddress'

// The helper starts with Mousse Plus on: `MOUSSE_NET_PLUS_URL` is the default Plus address unless the app's
// environment names another one (dev, staging) or `off`, or the profile's Labs setting names one.

describe('the Plus address the helper gets', () => {
  it('passes http on loopback only to a debug helper; a packaged app gets the default instead', () => {
    const env = { [PLUS_URL_VARIABLE]: 'http://127.0.0.1:8788' }
    expect(plusUrl(env, { localHttp: true })).toBe('http://127.0.0.1:8788')
    expect(plusUrl(env, { localHttp: false })).toBe(DEFAULT_PLUS_URL)
    expect(plusUrl({ [PLUS_URL_VARIABLE]: 'https://staging.mousse.work' }, { localHttp: false })).toBe('https://staging.mousse.work')
  })
})
