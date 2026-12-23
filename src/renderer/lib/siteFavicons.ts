import { useSyncExternalStore } from 'react'

/**
 * In-memory renderer cache for site favicons fetched by the main process
 * (`siteFavicons:get`). Never hits third-party origins directly; falls back to
 * `SiteMarkIcon` when unavailable, blocked, or offline.
 */

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.invalid', '.internal', '.home.arpa']
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/

const cache = new Map<string, string | null>()
const pending = new Set<string>()
const listeners = new Set<() => void>()
let version = 0

function notify(): void {
  version += 1
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Public `https:` hostname eligible for favicon lookup, or null for local/non-https/IP links. */
export function faviconHostForUrl(href: string): string | null {
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null
  if (url.port && url.port !== '443') return null
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  if (!host || host.length < 4 || host.length > 253 || !host.includes('.')) return null
  if (host.includes(':') || IPV4.test(host)) return null
  if (host === 'localhost' || BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) return null
  if (!host.split('.').every((label) => HOST_LABEL.test(label))) return null
  return host
}

const SAFE_RASTER_DATA_URL = /^data:image\/(?:png|x-icon|jpeg|gif|webp);base64,/

function ensureFetched(host: string): void {
  if (cache.has(host) || pending.has(host)) return
  const getFavicon = typeof window !== 'undefined' ? window.mousse?.siteFavicons?.get : undefined
  if (typeof getFavicon !== 'function') return
  pending.add(host)
  void getFavicon(host).then(
    (dataUrl) => {
      pending.delete(host)
      cache.set(host, typeof dataUrl === 'string' && SAFE_RASTER_DATA_URL.test(dataUrl) ? dataUrl : null)
      notify()
    },
    () => {
      pending.delete(host)
      cache.set(host, null)
      notify()
    }
  )
}

/** Marks a favicon as undecodable so this session falls back to `SiteMarkIcon`. */
export function markSiteFaviconBroken(host: string): void {
  if (cache.get(host) === null) return
  cache.set(host, null)
  notify()
}

/** Returns the cached `data:` favicon URL for an `https:` web link, or null to show the fallback mark. */
export function useSiteFavicon(href: string | null): { host: string | null; url: string | null } {
  const host = href ? faviconHostForUrl(href) : null
  useSyncExternalStore(subscribe, () => version, () => version)
  if (!host) return { host: null, url: null }
  if (!cache.has(host)) {
    ensureFetched(host)
    return { host, url: null }
  }
  return { host, url: cache.get(host) ?? null }
}
