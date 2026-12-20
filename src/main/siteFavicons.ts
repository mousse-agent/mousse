import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import * as https from 'node:https'
import { isPublicAddress } from '../mms/net-public/publicFetch'
import { imageTypeOfBytes } from '../shared/replyImages'

/**
 * Fetches site favicons directly from each link's origin for chat web links.
 * Every hop is `https:` on port 443 with no cookies, credentials or referrer,
 * DNS-pinned to verified public addresses. Only small raster icons (PNG, ICO,
 * JPEG, GIF, WebP) are accepted — never SVG.
 */

export const SITE_FAVICON_MAX_BYTES = 64 * 1024
export const SITE_FAVICON_TIMEOUT_MS = 4_000
export const SITE_FAVICON_MAX_REDIRECTS = 2
export const SITE_FAVICON_CACHE_MAX = 500
export const SITE_FAVICON_FAILURE_TTL_MS = 60 * 60_000
export const SITE_FAVICON_MAX_CONCURRENT = 4

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.invalid', '.internal', '.home.arpa']
const ICON_PATHS = ['/favicon.ico', '/apple-touch-icon.png'] as const

/** Validates a bare public `https:` hostname (no scheme, path, port, credentials, IP literal, or local suffix). */
export function normalizeFaviconHost(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const host = raw.trim().toLowerCase().replace(/\.$/, '')
  if (!host || host.length < 4 || host.length > 253 || !host.includes('.')) return null
  if (isIP(host) !== 0) return null
  if (host === 'localhost' || BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) return null
  const labels = host.split('.')
  if (!labels.every((label) => HOST_LABEL.test(label))) return null
  return host
}

/** Raster image MIME type from magic bytes, including ICO; undefined for SVG, HTML, or unknown data. */
export function faviconMimeOfBytes(bytes: Uint8Array): string | undefined {
  const imageMime = imageTypeOfBytes(bytes)
  if (imageMime) return imageMime
  if (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
    return 'image/x-icon'
  }
  return undefined
}

class ConnectionFailure extends Error {}
type Hop = { kind: 'redirect'; location: string } | { kind: 'icon'; dataUrl: string } | { kind: 'miss' }

function safeHttpsUrl(value: string, base?: URL): URL | null {
  let url: URL
  try {
    url = base ? new URL(value, base) : new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null
  if (url.port && url.port !== '443') return null
  const host = normalizeFaviconHost(url.hostname)
  if (!host) return null
  url.hash = ''
  return url
}

async function resolvePublic(hostname: string, signal: AbortSignal): Promise<Array<{ address: string; family: number }> | null> {
  if (isIP(hostname) !== 0 || signal.aborted) return null
  let onAbort: (() => void) | undefined
  let addresses: Array<{ address: string; family: number }> | null
  try {
    const aborted = new Promise<null>((resolve) => {
      onAbort = () => resolve(null)
      signal.addEventListener('abort', onAbort, { once: true })
    })
    addresses = await Promise.race([lookup(hostname, { all: true }), aborted])
  } catch {
    return null
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
  if (!addresses || !addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) return null
  return addresses
}

function requestIconHop(url: URL, pinned: { address: string; family: number }, signal: AbortSignal): Promise<Hop> {
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '')
  return new Promise<Hop>((resolve, reject) => {
    let responded = false
    const req = https.request(
      {
        protocol: 'https:',
        hostname,
        port: 443,
        path: url.pathname + url.search,
        method: 'GET',
        agent: false,
        family: pinned.family,
        servername: hostname,
        headers: {
          host: url.host,
          'user-agent': 'Mousse',
          accept: 'image/png, image/x-icon, image/vnd.microsoft.icon, image/jpeg, image/gif, image/webp'
        },
        signal,
        lookup: (_host, _options, callback) => callback(null, pinned.address, pinned.family)
      },
      (res) => {
        responded = true
        const status = res.statusCode ?? 0
        if (status >= 300 && status < 400 && typeof res.headers.location === 'string') {
          res.destroy()
          resolve({ kind: 'redirect', location: res.headers.location })
          return
        }
        if (status < 200 || status >= 300) {
          res.destroy()
          resolve({ kind: 'miss' })
          return
        }
        const declared = Number(res.headers['content-length'])
        if (Number.isFinite(declared) && declared > SITE_FAVICON_MAX_BYTES) {
          res.destroy()
          resolve({ kind: 'miss' })
          return
        }
        const chunks: Buffer[] = []
        let size = 0
        let checked = false
        let settled = false
        const done = (hop: Hop) => {
          if (settled) return
          settled = true
          resolve(hop)
        }
        res.on('data', (chunk: Buffer) => {
          if (settled) return
          size += chunk.length
          if (size > SITE_FAVICON_MAX_BYTES) {
            res.destroy()
            req.destroy()
            done({ kind: 'miss' })
            return
          }
          chunks.push(chunk)
          if (!checked && size >= 12) {
            checked = true
            if (!faviconMimeOfBytes(Buffer.concat(chunks))) {
              res.destroy()
              req.destroy()
              done({ kind: 'miss' })
            }
          }
        })
        res.on('error', () => done({ kind: 'miss' }))
        res.on('aborted', () => done({ kind: 'miss' }))
        res.on('end', () => {
          if (settled) return
          const bytes = Buffer.concat(chunks)
          const mime = faviconMimeOfBytes(bytes)
          if (!mime) done({ kind: 'miss' })
          else done({ kind: 'icon', dataUrl: `data:${mime};base64,${bytes.toString('base64')}` })
        })
      }
    )
    req.on('error', (error) => {
      if (signal.aborted) resolve({ kind: 'miss' })
      else if (!responded) reject(new ConnectionFailure(error.message))
      else resolve({ kind: 'miss' })
    })
    req.end()
  })
}

async function fetchUrlWithRedirects(initial: string, signal: AbortSignal): Promise<string | null> {
  let url = safeHttpsUrl(initial)
  for (let hop = 0; url && hop <= SITE_FAVICON_MAX_REDIRECTS; hop += 1) {
    if (signal.aborted) return null
    const addresses = await resolvePublic(url.hostname, signal)
    if (!addresses) return null
    let result: Hop = { kind: 'miss' }
    for (const pinned of addresses) {
      if (signal.aborted) return null
      try {
        result = await requestIconHop(url, pinned, signal)
        break
      } catch (error) {
        if (!(error instanceof ConnectionFailure)) return null
      }
    }
    if (result.kind === 'icon') return result.dataUrl
    if (result.kind !== 'redirect' || hop >= SITE_FAVICON_MAX_REDIRECTS) return null
    url = safeHttpsUrl(result.location, url)
  }
  return null
}

/** Fetches the origin's `/favicon.ico`, falling back to `/apple-touch-icon.png`. */
export async function fetchSiteFavicon(host: string): Promise<string | null> {
  const safeHost = normalizeFaviconHost(host)
  if (!safeHost) return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), SITE_FAVICON_TIMEOUT_MS)
  try {
    for (const path of ICON_PATHS) {
      if (controller.signal.aborted) return null
      const dataUrl = await fetchUrlWithRedirects(`https://${safeHost}${path}`, controller.signal)
      if (dataUrl) return dataUrl
    }
    return null
  } finally {
    clearTimeout(timer)
  }
}

export interface SiteFaviconCache {
  get: (host: unknown) => Promise<string | null>
}

export interface SiteFaviconCacheOptions {
  fetcher?: (host: string) => Promise<string | null>
  maxEntries?: number
  failureTtlMs?: number
  maxConcurrent?: number
  now?: () => number
}

/** Bounded in-memory LRU cache with negative caching, deduplication, and concurrency cap. */
export function createSiteFaviconCache(options: SiteFaviconCacheOptions = {}): SiteFaviconCache {
  const fetcher = options.fetcher ?? fetchSiteFavicon
  const maxEntries = options.maxEntries ?? SITE_FAVICON_CACHE_MAX
  const failureTtlMs = options.failureTtlMs ?? SITE_FAVICON_FAILURE_TTL_MS
  const maxConcurrent = options.maxConcurrent ?? SITE_FAVICON_MAX_CONCURRENT
  const now = options.now ?? Date.now

  const cache = new Map<string, { value: string | null; at: number }>()
  const inflight = new Map<string, Promise<string | null>>()
  let active = 0
  const waiters: Array<() => void> = []

  const acquire = async () => {
    if (active < maxConcurrent) {
      active += 1
      return
    }
    await new Promise<void>((resolve) => waiters.push(resolve))
  }

  const release = () => {
    const next = waiters.shift()
    if (next) next()
    else active -= 1
  }

  const store = (host: string, value: string | null) => {
    cache.delete(host)
    cache.set(host, { value, at: now() })
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }

  return {
    async get(rawHost: unknown): Promise<string | null> {
      const host = normalizeFaviconHost(rawHost)
      if (!host) return null
      const cached = cache.get(host)
      if (cached) {
        if (cached.value !== null || now() - cached.at < failureTtlMs) {
          cache.delete(host)
          cache.set(host, cached)
          return cached.value
        }
        cache.delete(host)
      }
      const existing = inflight.get(host)
      if (existing) return existing
      const work = (async () => {
        await acquire()
        try {
          const result = await fetcher(host).catch(() => null)
          store(host, result)
          return result
        } finally {
          release()
          inflight.delete(host)
        }
      })()
      inflight.set(host, work)
      return work
    }
  }
}
