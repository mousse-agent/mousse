import type { Session } from 'electron'

/**
 * Browser identity for native tab sessions:
 * - Every session reports Chrome's reduced User-Agent (built from the running Chromium major version, with no
 *   `Electron/...` or app token) and Chromium's own low-entropy client hints (`Sec-CH-UA`, `Sec-CH-UA-Mobile`,
 *   `Sec-CH-UA-Platform`) on trustworthy origins where Electron omits them on navigations. That matches
 *   `navigator.userAgentData.brands` and lets sites like WhatsApp Web and Microsoft Teams work normally.
 * - Requests to `accounts.google.com` keep Electron's original default User-Agent without injected client hints,
 *   because Google serves plain Chrome its full `GlifWebSignIn` check and rejects Electron there, while accepting
 *   Electron's User-Agent on `WebLiteSignIn` (see `docs/plans/native-browser.md`).
 */

const GOOGLE_AUTH_HOST = 'accounts.google.com'

export interface ChromeBrand {
  brand: string
  version: string
}

export type ClientHintHeaders = Record<'Sec-CH-UA' | 'Sec-CH-UA-Mobile' | 'Sec-CH-UA-Platform', string>

export interface BrowserIdentity {
  chromeUserAgent: string
  electronUserAgent: string
  clientHints: ClientHintHeaders | undefined
}

/** The platform part of Chrome's reduced User-Agent; its version is frozen in every Chrome. */
export function chromeUserAgentPlatformToken(platform: string): string {
  if (platform === 'darwin') return 'Macintosh; Intel Mac OS X 10_15_7'
  if (platform === 'win32') return 'Windows NT 10.0; Win64; x64'
  return 'X11; Linux x86_64'
}

/** The major version of a Chromium version (`152.0.7977.169` -> `152`), or undefined for anything else. */
export function chromeMajorVersion(chromeVersion: string | undefined): number | undefined {
  const major = /^(\d+)\.\d/.exec(chromeVersion ?? '')?.[1]
  return major ? Number(major) : undefined
}

/** Chrome's reduced User-Agent for `chromeVersion` on `platform` (Node's `process.platform`), or undefined without a version. */
export function reducedChromeUserAgent(chromeVersion: string | undefined, platform: string): string | undefined {
  const major = chromeMajorVersion(chromeVersion)
  if (major === undefined) return undefined
  return `Mozilla/5.0 (${chromeUserAgentPlatformToken(platform)}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
}

const GREASE_CHARACTERS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_']
const GREASE_VERSIONS = ['8', '99', '24']

/**
 * Chromium's brand list for a major version, as Chromium builds it when no product brand is set (Electron's case): a
 * GREASE brand (`Not?A_Brand` for 152) and `Chromium`, ordered by the major version.
 */
export function chromiumBrands(major: number): ChromeBrand[] {
  const grease: ChromeBrand = {
    brand: `Not${GREASE_CHARACTERS[major % GREASE_CHARACTERS.length]}A${GREASE_CHARACTERS[(major + 1) % GREASE_CHARACTERS.length]}Brand`,
    version: GREASE_VERSIONS[major % GREASE_VERSIONS.length]
  }
  const chromium: ChromeBrand = { brand: 'Chromium', version: String(major) }
  return major % 2 === 0 ? [grease, chromium] : [chromium, grease]
}

/** `Sec-CH-UA-Platform`'s value for Node's `process.platform`, matching the User-Agent's platform token. */
export function clientHintPlatform(platform: string): string {
  if (platform === 'darwin') return 'macOS'
  if (platform === 'win32') return 'Windows'
  return 'Linux'
}

/** The low-entropy client hints for `chromeVersion` on `platform`, as header values, or undefined without a version. */
export function chromeClientHintHeaders(chromeVersion: string | undefined, platform: string): ClientHintHeaders | undefined {
  const major = chromeMajorVersion(chromeVersion)
  if (major === undefined) return undefined
  return {
    'Sec-CH-UA': chromiumBrands(major).map(({ brand, version }) => `"${brand}";v="${version}"`).join(', '),
    'Sec-CH-UA-Mobile': '?0',
    'Sec-CH-UA-Platform': `"${clientHintPlatform(platform)}"`
  }
}

/**
 * Whether Chromium sends client hints to `url`: only to a potentially trustworthy origin (HTTPS and secure WebSockets,
 * and localhost or a loopback address over plain HTTP).
 */
export function sendsClientHints(url: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol === 'https:' || parsed.protocol === 'wss:') return true
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'ws:') return false
  const host = parsed.hostname.toLowerCase()
  return host === 'localhost' || host.endsWith('.localhost') || /^127(\.\d{1,3}){3}$/.test(host) || host === '[::1]'
}

/** Whether `url` is Google's sign-in host, which keeps Electron's default User-Agent so Google serves `WebLiteSignIn`. */
export function usesElectronUserAgent(url: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') return false
  return parsed.hostname.toLowerCase() === GOOGLE_AUTH_HOST
}

/**
 * Rewrites outgoing request headers for a native tab session:
 * - `accounts.google.com` gets Electron's original User-Agent and no injected client hints.
 * - Other trustworthy origins keep the session's plain Chrome User-Agent and receive any missing low-entropy client hints.
 */
export function browserRequestHeaders(
  url: string,
  headers: Record<string, string>,
  identity: BrowserIdentity
): Record<string, string> {
  if (usesElectronUserAgent(url)) {
    const existingKey = Object.keys(headers).find((name) => name.toLowerCase() === 'user-agent')
    return { ...headers, [existingKey ?? 'User-Agent']: identity.electronUserAgent }
  }
  if (!identity.clientHints || !sendsClientHints(url)) return headers
  const present = new Set(Object.keys(headers).map((name) => name.toLowerCase()))
  const missing = Object.entries(identity.clientHints).filter(([name]) => !present.has(name.toLowerCase()))
  if (missing.length === 0) return headers
  return { ...headers, ...Object.fromEntries(missing) }
}

type IdentitySession = Pick<Session, 'getUserAgent' | 'setUserAgent' | 'webRequest'>

/** Configures one native tab session once: plain Chrome by default, Electron's original UA for `accounts.google.com`. */
export function applyBrowserIdentity(
  session: IdentitySession,
  options: { chromeVersion?: string; platform?: string } = {}
): BrowserIdentity | undefined {
  const chromeVersion = options.chromeVersion ?? process.versions.chrome
  const platform = options.platform ?? process.platform
  const chromeUserAgent = reducedChromeUserAgent(chromeVersion, platform)
  if (!chromeUserAgent) return undefined
  const electronUserAgent = session.getUserAgent()
  const identity: BrowserIdentity = {
    chromeUserAgent,
    electronUserAgent,
    clientHints: chromeClientHintHeaders(chromeVersion, platform)
  }
  session.setUserAgent(chromeUserAgent)
  session.webRequest.onBeforeSendHeaders((details, callback) => {
    callback({ cancel: false, requestHeaders: browserRequestHeaders(details.url, details.requestHeaders, identity) })
  })
  return identity
}
