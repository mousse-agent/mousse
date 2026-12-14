import { describe, expect, it } from 'vitest'
import { helperEnv } from '../../src/mms/netEngine/helper/process'
import { DEFAULT_PLUS_URL, PLUS_URL_VARIABLE, plusUrl } from '../../src/mms/netEngine/plusAddress'

// The helper starts with Mousse Plus on: `MOUSSE_NET_PLUS_URL` is the default Plus address unless the app's
// environment names another one (dev, staging) or `off`.

describe('the Plus address the helper gets', () => {
  it('is the default Plus address when nothing names one', () => {
    expect(DEFAULT_PLUS_URL).toBe('https://mousse.work')
    expect(helperEnv({ PATH: '/bin' })[PLUS_URL_VARIABLE]).toBe('https://mousse.work')
    expect(helperEnv({ [PLUS_URL_VARIABLE]: '  ' })[PLUS_URL_VARIABLE]).toBe('https://mousse.work')
  })

  it('is the one the environment names, for staging or a local stand-in', () => {
    expect(helperEnv({ [PLUS_URL_VARIABLE]: 'https://staging.mousse.work/' })[PLUS_URL_VARIABLE]).toBe(
      'https://staging.mousse.work'
    )
    expect(plusUrl({ [PLUS_URL_VARIABLE]: 'http://127.0.0.1:8787' })).toBe('http://127.0.0.1:8787')
    expect(plusUrl({ [PLUS_URL_VARIABLE]: 'HTTPS://Plus.Example:8443' })).toBe('https://plus.example:8443')
  })

  it('is left out with off, so the helper runs without Plus', () => {
    for (const off of ['off', '0']) {
      const env = helperEnv({ PATH: '/bin', [PLUS_URL_VARIABLE]: off })
      expect(PLUS_URL_VARIABLE in env).toBe(false)
      expect(env.PATH).toBe('/bin')
    }
  })

  it('falls back to the default for a value the helper would refuse, so the helper still starts', () => {
    for (const bad of [
      'mousse.work',
      'http://mousse.work',
      'https://mousse.work/v1',
      'https://mousse.work/?x=1',
      'https://user@mousse.work',
      'ftp://mousse.work'
    ]) {
      expect(plusUrl({ [PLUS_URL_VARIABLE]: bad }), bad).toBe(DEFAULT_PLUS_URL)
    }
  })
})
