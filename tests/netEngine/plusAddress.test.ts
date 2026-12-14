import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { envForBinary, helperEnv } from '../../src/mms/netEngine/helper/process'
import {
  ACCOUNT_ACCESS_VARIABLE,
  checkPlusAddress,
  DEFAULT_PLUS_URL,
  PLUS_URL_VARIABLE,
  plusUrl,
  plusUrlFromEnvironment
} from '../../src/mms/netEngine/plusAddress'

// The helper starts with Mousse Plus on: `MOUSSE_NET_PLUS_URL` is the default Plus address unless the app's
// environment names another one (dev, staging) or `off`, or the profile's Labs setting names one.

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

  it('passes http on loopback only to a debug helper; a packaged app gets the default instead', () => {
    const env = { [PLUS_URL_VARIABLE]: 'http://127.0.0.1:8788' }
    expect(plusUrl(env, { localHttp: true })).toBe('http://127.0.0.1:8788')
    expect(plusUrl(env, { localHttp: false })).toBe(DEFAULT_PLUS_URL)
    expect(plusUrl({ [PLUS_URL_VARIABLE]: 'https://staging.mousse.work' }, { localHttp: false })).toBe('https://staging.mousse.work')
  })

  it('adds nothing for a helper named by MOUSSE_NET_HELPER, which may predate Plus, unless the variable is set', () => {
    expect(PLUS_URL_VARIABLE in helperEnv({ MOUSSE_NET_HELPER: '/opt/old-helper' })).toBe(false)
    expect(
      helperEnv({ MOUSSE_NET_HELPER: '/opt/helper', [PLUS_URL_VARIABLE]: 'https://staging.mousse.work' })[PLUS_URL_VARIABLE]
    ).toBe('https://staging.mousse.work')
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

  it("is the profile's Labs setting when the environment names none", () => {
    const setting = 'https://mousse.avarnic.com'
    expect(helperEnv({ PATH: '/bin' }, setting)[PLUS_URL_VARIABLE]).toBe(setting)
    expect(helperEnv({ [PLUS_URL_VARIABLE]: ' ' }, setting)[PLUS_URL_VARIABLE]).toBe(setting)
    // Asked for by the setting, a helper named by MOUSSE_NET_HELPER gets it too.
    expect(helperEnv({ MOUSSE_NET_HELPER: '/opt/helper' }, setting)[PLUS_URL_VARIABLE]).toBe(setting)
    // A setting the helper would refuse (a file edited by hand) is not passed on.
    expect(plusUrl({}, { setting: 'https://mousse.avarnic.com/x' })).toBe(DEFAULT_PLUS_URL)
    // The setting is https only: a release helper would refuse a loopback http one and not start.
    expect(plusUrl({}, { setting: 'http://127.0.0.1:8787', localHttp: true })).toBe(DEFAULT_PLUS_URL)
  })

  it('lets the environment win over the setting, off included', () => {
    const setting = 'https://mousse.avarnic.com'
    expect(plusUrl({ [PLUS_URL_VARIABLE]: 'https://staging.mousse.work' }, { setting })).toBe('https://staging.mousse.work')
    expect(PLUS_URL_VARIABLE in helperEnv({ [PLUS_URL_VARIABLE]: 'off' }, setting)).toBe(false)
    expect(plusUrlFromEnvironment({ [PLUS_URL_VARIABLE]: ' https://plus.example ' })).toBe('https://plus.example')
    expect(plusUrlFromEnvironment({ [PLUS_URL_VARIABLE]: ' ' })).toBeUndefined()
    expect(plusUrlFromEnvironment({})).toBeUndefined()
  })
})

describe('a Plus address typed in Labs', () => {
  it('is taken as the origin the helper takes', () => {
    expect(checkPlusAddress(' https://mousse.avarnic.com ')).toBe('https://mousse.avarnic.com')
    expect(checkPlusAddress('https://mousse.avarnic.com/')).toBe('https://mousse.avarnic.com')
    expect(checkPlusAddress('HTTPS://Plus.Example:8443')).toBe('https://plus.example:8443')
  })

  it('takes an explicit default port as the same origin, as the helper does', () => {
    expect(checkPlusAddress('https://plus.example:443')).toBe('https://plus.example')
    expect(checkPlusAddress('https://plus.example:443/')).toBe('https://plus.example')
    expect(checkPlusAddress('http://127.0.0.1:80')).toBe('http://127.0.0.1')
    expect(checkPlusAddress('https://plus.example:80')).toBe('https://plus.example:80')
    // From the environment too: it wins over the setting, and the helper gets the address it names.
    expect(plusUrl({ [PLUS_URL_VARIABLE]: 'https://plus.example:443' }, { setting: 'https://mousse.avarnic.com' })).toBe(
      'https://plus.example'
    )
  })

  it('is refused with a path, query, fragment, user, another scheme or no scheme', () => {
    for (const bad of [
      '',
      'mousse.avarnic.com',
      'https://mousse.avarnic.com/v1',
      'https://mousse.avarnic.com/?',
      'https://mousse.avarnic.com#x',
      'https://user@mousse.avarnic.com',
      'ftp://mousse.avarnic.com',
      'http://mousse.avarnic.com'
    ])
      expect(checkPlusAddress(bad), bad).toBeUndefined()
  })

  it('takes http only on loopback, and only for a debug helper', () => {
    expect(checkPlusAddress('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787')
    expect(checkPlusAddress('http://localhost:8787')).toBe('http://localhost:8787')
    expect(checkPlusAddress('http://127.0.0.1:8787', { localHttp: false })).toBeUndefined()
    expect(checkPlusAddress('https://mousse.avarnic.com', { localHttp: false })).toBe('https://mousse.avarnic.com')
  })
})

// Account access (mousse-net docs/account-trust-design.md): phones on this computer's Plus account get in with no
// pairing. It is on with Plus, so this computer links as a computer from its first sign-in.
describe('account access for the helper', () => {
  it('is on whenever the helper has Plus', () => {
    expect(helperEnv({ PATH: '/bin' })[ACCOUNT_ACCESS_VARIABLE]).toBe('1')
    expect(helperEnv({ [PLUS_URL_VARIABLE]: 'https://staging.mousse.work' })[ACCOUNT_ACCESS_VARIABLE]).toBe('1')
  })

  it('is left out without Plus', () => {
    expect(ACCOUNT_ACCESS_VARIABLE in helperEnv({ [PLUS_URL_VARIABLE]: 'off' })).toBe(false)
    expect(ACCOUNT_ACCESS_VARIABLE in helperEnv({ [PLUS_URL_VARIABLE]: 'off', [ACCOUNT_ACCESS_VARIABLE]: '1' })).toBe(false)
  })

  it('can be turned off with 0, and any other value reads as on (the helper refuses one out of range)', () => {
    expect(helperEnv({ [ACCOUNT_ACCESS_VARIABLE]: '0' })[ACCOUNT_ACCESS_VARIABLE]).toBe('0')
    expect(helperEnv({ [ACCOUNT_ACCESS_VARIABLE]: 'yes' })[ACCOUNT_ACCESS_VARIABLE]).toBe('1')
  })

  it('adds nothing for a helper named by MOUSSE_NET_HELPER, which may predate it, unless the variable is set', () => {
    const named = { MOUSSE_NET_HELPER: '/opt/helper', [PLUS_URL_VARIABLE]: 'https://staging.mousse.work' }
    expect(ACCOUNT_ACCESS_VARIABLE in helperEnv(named)).toBe(false)
    expect(helperEnv({ ...named, [ACCOUNT_ACCESS_VARIABLE]: '1' })[ACCOUNT_ACCESS_VARIABLE]).toBe('1')
  })
})

describe('account access for a development helper', () => {
  const PIN = 'ab'.repeat(20)
  const env = { [ACCOUNT_ACCESS_VARIABLE]: '1', PATH: '/bin' }

  it('is kept for an installed app, or when the app environment asks for it', () => {
    expect(envForBinary('/nowhere/mousse-helper', env, { packaged: true, appEnv: {} })[ACCOUNT_ACCESS_VARIABLE]).toBe('1')
    expect(
      envForBinary('/nowhere/mousse-helper', env, { packaged: false, appEnv: { [ACCOUNT_ACCESS_VARIABLE]: '1' }, pinned: PIN })[
        ACCOUNT_ACCESS_VARIABLE
      ]
    ).toBe('1')
  })

  it('is left out for a checkout helper with no stamp of this pin, which may refuse to start on it', () => {
    const out = envForBinary('/nowhere/mousse-helper', env, { packaged: false, appEnv: {}, pinned: PIN })
    expect(ACCOUNT_ACCESS_VARIABLE in out).toBe(false)
    expect(out.PATH).toBe('/bin')
  })
})

describe('account access for a development helper built from this pin', () => {
  it('is kept when the ENGINE_COMMIT beside the helper is the checkout pin', () => {
    const dir = mkdtempSync(join(tmpdir(), 'helper-pin-'))
    try {
      const pin = 'cd'.repeat(20)
      writeFileSync(join(dir, 'ENGINE_COMMIT'), `${pin}\n`)
      const env = { [ACCOUNT_ACCESS_VARIABLE]: '1' }
      expect(envForBinary(join(dir, 'mousse-helper'), env, { packaged: false, appEnv: {}, pinned: pin })[ACCOUNT_ACCESS_VARIABLE]).toBe('1')
      expect(ACCOUNT_ACCESS_VARIABLE in envForBinary(join(dir, 'mousse-helper'), env, { packaged: false, appEnv: {}, pinned: 'ef'.repeat(20) })).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
