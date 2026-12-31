/**
 * Native browser tabs present Chrome's reduced User-Agent (plus Chromium's own low-entropy client hints on trustworthy
 * origins) everywhere except `accounts.google.com`, where outgoing requests keep Electron's default User-Agent so
 * Google serves `WebLiteSignIn` instead of rejecting Electron on `GlifWebSignIn` (docs/plans/native-browser.md).
 * Nothing in main overrides `app.userAgentFallback`, and only `browser/browserIdentity.ts` sets a session User-Agent.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  applyBrowserIdentity,
  browserRequestHeaders,
  chromeClientHintHeaders,
  reducedChromeUserAgent,
  usesElectronUserAgent
} from '../src/main/browser/browserIdentity'

const MAIN = join(__dirname, '../src/main')

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sources(path)
    return /\.(ts|tsx|mts|cts|js|mjs)$/.test(name) ? [path] : []
  })
}

const ELECTRON_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) mousse/0.4.2 Chrome/152.0.7977.169 Electron/44.12.2 Safari/537.36'

describe("the native browser's User-Agent", () => {
  it('leaves app.userAgentFallback untouched and confines session UA overrides to browser/browserIdentity.ts', () => {
    const appOverrides = sources(MAIN).filter((path) => /userAgentFallback/.test(readFileSync(path, 'utf8')))
    expect(appOverrides.map((path) => path.slice(MAIN.length + 1))).toEqual([])

    const sessionOverrides = sources(MAIN)
      .filter((path) => /setUserAgent\s*\(|\.userAgent\s*=/.test(readFileSync(path, 'utf8')))
      .map((path) => path.slice(MAIN.length + 1).replaceAll('\\', '/'))
    expect(sessionOverrides).toEqual(['browser/browserIdentity.ts'])
  })

  // Inputs that change which identity and client hints a request receives:
  // - Google sign-in host (exact hostname, case-insensitive, https/http) vs sibling/spoofed Google hosts
  // - Trustworthy origins (https, wss, http localhost/127.0.0.1/[::1]) vs plain external http vs non-web URLs
  // - Incoming headers: missing client hints, existing lowercase client hints (XHR), lowercase user-agent key
  // - Platforms: linux, darwin, win32
  it.each([
    ['https://accounts.google.com/ServiceLogin', true],
    ['https://ACCOUNTS.GOOGLE.COM/o/oauth2/v2/auth', true],
    ['https://mail.google.com/mail/u/0/', false],
    ['https://meet.google.com/', false],
    ['https://accounts.google.com.evil.com/', false],
    ['https://evilaccounts.google.com/', false],
    ['https://web.whatsapp.com/', false],
    ['https://teams.microsoft.com/', false],
    ['about:blank', false],
    ['not a url', false]
  ])('usesElectronUserAgent(%s) === %s', (url, expected) => {
    expect(usesElectronUserAgent(url)).toBe(expected)
  })

  it('builds reduced Chrome User-Agent and matching client hints per platform', () => {
    expect(reducedChromeUserAgent('152.0.7977.169', 'linux')).toBe(
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36'
    )
    expect(reducedChromeUserAgent('152.0.7977.169', 'darwin')).toBe(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36'
    )
    expect(reducedChromeUserAgent('152.0.7977.169', 'win32')).toBe(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36'
    )
    expect(chromeClientHintHeaders('152.0.7977.169', 'linux')).toEqual({
      'Sec-CH-UA': '"Not?A_Brand";v="24", "Chromium";v="152"',
      'Sec-CH-UA-Mobile': '?0',
      'Sec-CH-UA-Platform': '"Linux"'
    })
    expect(chromeClientHintHeaders('152.0.7977.169', 'darwin')?.['Sec-CH-UA-Platform']).toBe('"macOS"')
    expect(chromeClientHintHeaders('152.0.7977.169', 'win32')?.['Sec-CH-UA-Platform']).toBe('"Windows"')
  })

  it('rewrites request headers: Electron UA on accounts.google.com, Chrome UA + client hints on trustworthy origins, no hints on plain external HTTP', () => {
    const chromeUserAgent = reducedChromeUserAgent('152.0.7977.169', 'linux')!
    const identity = {
      chromeUserAgent,
      electronUserAgent: ELECTRON_UA,
      clientHints: chromeClientHintHeaders('152.0.7977.169', 'linux')
    }

    // Normal HTTPS site (WhatsApp, Teams) gets missing low-entropy client hints and keeps Chrome UA.
    expect(browserRequestHeaders('https://web.whatsapp.com/', { 'User-Agent': chromeUserAgent }, identity)).toEqual({
      'User-Agent': chromeUserAgent,
      'Sec-CH-UA': '"Not?A_Brand";v="24", "Chromium";v="152"',
      'Sec-CH-UA-Mobile': '?0',
      'Sec-CH-UA-Platform': '"Linux"'
    })

    // Existing Chromium client hints (e.g. XHR) are preserved without duplicates.
    expect(
      browserRequestHeaders(
        'https://teams.microsoft.com/api',
        { 'User-Agent': chromeUserAgent, 'sec-ch-ua': '"Custom";v="1"', 'sec-ch-ua-mobile': '?0', 'sec-ch-ua-platform': '"Linux"' },
        identity
      )
    ).toEqual({
      'User-Agent': chromeUserAgent,
      'sec-ch-ua': '"Custom";v="1"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"Linux"'
    })

    // Plain external HTTP gets no client hints; loopback HTTP is trustworthy and gets them.
    expect(browserRequestHeaders('http://example.com/', { 'User-Agent': chromeUserAgent }, identity)).toEqual({
      'User-Agent': chromeUserAgent
    })
    expect(browserRequestHeaders('http://127.0.0.1:8080/', { 'User-Agent': chromeUserAgent }, identity)).toHaveProperty(
      'Sec-CH-UA',
      '"Not?A_Brand";v="24", "Chromium";v="152"'
    )

    // accounts.google.com keeps Electron's original UA (reusing existing header casing) and adds no client hints.
    expect(browserRequestHeaders('https://accounts.google.com/ServiceLogin', { 'user-agent': chromeUserAgent }, identity)).toEqual({
      'user-agent': ELECTRON_UA
    })
  })

  it('wires applyBrowserIdentity on a session before mutating its User-Agent', () => {
    let currentUa = ELECTRON_UA
    let listener: ((details: { url: string; requestHeaders: Record<string, string> }, cb: (res: { cancel: boolean; requestHeaders?: Record<string, string> }) => void) => void) | undefined
    const fakeSession = {
      getUserAgent: () => currentUa,
      setUserAgent: vi.fn((ua: string) => { currentUa = ua }),
      webRequest: {
        onBeforeSendHeaders: vi.fn((fn) => { listener = fn })
      }
    } as unknown as Parameters<typeof applyBrowserIdentity>[0]

    const identity = applyBrowserIdentity(fakeSession, { chromeVersion: '152.0.7977.169', platform: 'linux' })
    expect(identity?.electronUserAgent).toBe(ELECTRON_UA)
    expect(currentUa).toBe('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36')
    expect(listener).toBeTypeOf('function')

    let googleHeaders: Record<string, string> | undefined
    listener!({ url: 'https://accounts.google.com/ServiceLogin', requestHeaders: { 'User-Agent': currentUa } }, (res) => {
      googleHeaders = res.requestHeaders
    })
    expect(googleHeaders).toEqual({ 'User-Agent': ELECTRON_UA })

    let whatsappHeaders: Record<string, string> | undefined
    listener!({ url: 'https://web.whatsapp.com/', requestHeaders: { 'User-Agent': currentUa } }, (res) => {
      whatsappHeaders = res.requestHeaders
    })
    expect(whatsappHeaders?.['User-Agent']).toBe(currentUa)
    expect(whatsappHeaders?.['Sec-CH-UA']).toBe('"Not?A_Brand";v="24", "Chromium";v="152"')
  })
})
