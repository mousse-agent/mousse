/**
 * What the in-app browser tells sites it is: Chrome's reduced User-Agent built from the Chromium version Electron runs,
 * with no `Electron/...` or app product in it, and the low-entropy client hints (`Sec-CH-UA`, `Sec-CH-UA-Mobile`,
 * `Sec-CH-UA-Platform`) Chromium itself would send with it. Sign-in pages reject or alter their flows for an
 * Electron-branded browser, and a site that compares the User-Agent with the client hints must find them agreeing.
 *
 * The brand list is Chromium's own (a GREASE brand and `Chromium`, in the order Chromium picks from the major version),
 * the same list `navigator.userAgentData.brands` reports in pages and in workers, so every place a site can read it
 * says the same thing. No `Google Chrome` brand is claimed: nothing could make a worker's `navigator.userAgentData` say it.
 */

/** The platform part of Chrome's reduced User-Agent; its version is frozen in every Chrome. */
export function chromeUserAgentPlatformToken(platform: string): string {
  if (platform === 'darwin') return 'Macintosh; Intel Mac OS X 10_15_7'
  if (platform === 'win32') return 'Windows NT 10.0; Win64; x64'
  return 'X11; Linux x86_64'
}

/** The major version of a Chromium version (`150.0.7871.129` → `150`), or undefined for anything else. */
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

export interface ChromeBrand {
  brand: string
  version: string
}

const GREASE_CHARACTERS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_']
const GREASE_VERSIONS = ['8', '99', '24']

/**
 * Chromium's brand list for a major version, as Chromium builds it when no product brand is set (Electron's case): a
 * GREASE brand (`Not;A=Brand` for 150) and `Chromium`, ordered by the major version.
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

export type ClientHintHeaders = Record<'Sec-CH-UA' | 'Sec-CH-UA-Mobile' | 'Sec-CH-UA-Platform', string>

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

/**
 * The request headers with the client hints a page request lacks added (Electron leaves them off a tab's own
 * navigations, where Chrome sends them). Hints Chromium already put on the request are its own and stay as they are;
 * a request to an origin Chrome sends no hints to gets none. Header names are matched without regard to case.
 */
export function withClientHints(
  url: string,
  headers: Record<string, string>,
  hints: ClientHintHeaders | undefined
): Record<string, string> {
  if (!hints || !sendsClientHints(url)) return headers
  const present = new Set(Object.keys(headers).map((name) => name.toLowerCase()))
  const missing = Object.entries(hints).filter(([name]) => !present.has(name.toLowerCase()))
  if (missing.length === 0) return headers
  return { ...headers, ...Object.fromEntries(missing) }
}
