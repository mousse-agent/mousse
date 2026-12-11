/**
 * What the in-app browser tells sites it is: Chrome's reduced User-Agent and the client hints Chromium sends with it.
 * The real app's pages are checked by hand (see the PR); these rows pin the rules.
 */
import { describe, expect, it } from 'vitest'
import {
  chromeClientHintHeaders,
  chromiumBrands,
  reducedChromeUserAgent,
  withClientHints
} from '../src/shared/browser/chromeIdentity'

describe('Chrome\'s reduced User-Agent', () => {
  it.each([
    ['darwin', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36'],
    ['win32', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36'],
    ['linux', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36']
  ])('on %s keeps only the major version, with no Electron or app product', (platform, expected) => {
    expect(reducedChromeUserAgent('150.0.7871.129', platform)).toBe(expected)
  })

  it.each([undefined, '', 'nightly'])('is not made up without a Chromium version (%s)', (version) => {
    expect(reducedChromeUserAgent(version, 'darwin')).toBeUndefined()
    expect(chromeClientHintHeaders(version, 'darwin')).toBeUndefined()
  })
})

describe('the brand list, as Chromium builds it', () => {
  // 150 is what Electron 43's own pages report (navigator.userAgentData.brands, Sec-CH-UA); the GREASE brands of 120,
  // 131 and 140 are those real Chrome sends.
  it.each([
    [150, [{ brand: 'Not;A=Brand', version: '8' }, { brand: 'Chromium', version: '150' }]],
    [140, [{ brand: 'Not=A?Brand', version: '24' }, { brand: 'Chromium', version: '140' }]],
    [131, [{ brand: 'Chromium', version: '131' }, { brand: 'Not_A Brand', version: '24' }]],
    [120, [{ brand: 'Not_A Brand', version: '8' }, { brand: 'Chromium', version: '120' }]]
  ])('for %i', (major, brands) => {
    expect(chromiumBrands(major)).toEqual(brands)
  })

  it.each([
    ['darwin', '"macOS"'],
    ['win32', '"Windows"'],
    ['linux', '"Linux"']
  ])('client hint headers on %s', (platform, platformHint) => {
    expect(chromeClientHintHeaders('150.0.7871.129', platform)).toEqual({
      'Sec-CH-UA': '"Not;A=Brand";v="8", "Chromium";v="150"',
      'Sec-CH-UA-Mobile': '?0',
      'Sec-CH-UA-Platform': platformHint
    })
  })
})

describe('which requests get client hints added', () => {
  const hints = chromeClientHintHeaders('150.0.7871.129', 'darwin')!
  const added = { ...hints }

  it.each([
    ['an HTTPS navigation without them', 'https://accounts.example.com/', {}, added],
    ['a page on localhost over HTTP', 'http://localhost:3000/', {}, added],
    ['a page on a loopback address', 'http://127.0.0.1:8080/x', {}, added],
    ['a secure WebSocket', 'wss://example.com/socket', {}, added],
    ['a plain HTTP site, which Chrome sends none to', 'http://example.com/', {}, {}],
    ['a non-web address', 'file:///tmp/page.html', {}, {}],
    ['a malformed address', 'not a url', {}, {}],
    // Chromium's own hints stay as they are, whatever the case of their names.
    ['a request Chromium already gave them', 'https://example.com/api', { 'sec-ch-ua': 'own', 'sec-ch-ua-mobile': '?0', 'sec-ch-ua-platform': '"macOS"' }, {}],
    ['a request with only some of them', 'https://example.com/api', { 'sec-ch-ua': 'own' }, { 'Sec-CH-UA-Mobile': '?0', 'Sec-CH-UA-Platform': '"macOS"' }]
  ])('%s', (_name, url, headers: Record<string, string>, extra) => {
    expect(withClientHints(url, { Accept: '*/*', ...headers }, hints)).toEqual({ Accept: '*/*', ...headers, ...extra })
  })
})
