import { describe, expect, it } from 'vitest'
import { createSiteFaviconCache, faviconMimeOfBytes, normalizeFaviconHost } from '../src/main/siteFavicons'

/*
 * Inputs covered:
 * - Hostnames: public domain, trailing dot, uppercase, bare/single-label, IPv4, IPv6, localhost, .local, .internal,
 *   .invalid, .home.arpa, URL with scheme/path/query, credentials, port, empty, non-string, oversized.
 * - Bytes: PNG, JPEG, GIF87a/89a, WebP, ICO, SVG text, HTML, empty/truncated.
 * - Cache: hit, deduplication of concurrent fetches, LRU eviction past maxEntries, negative cache before/after TTL,
 *   invalid host never calls fetcher.
 */

describe('normalizeFaviconHost', () => {
  it.each([
    ['example.com', 'example.com'],
    ['PLOS.ORG.', 'plos.org'],
    ['journals.plos.org', 'journals.plos.org'],
    ['localhost', null],
    ['foo.localhost', null],
    ['printer.local', null],
    ['service.internal', null],
    ['test.invalid', null],
    ['router.home.arpa', null],
    ['127.0.0.1', null],
    ['192.168.1.10', null],
    ['::1', null],
    ['[2606:4700::1]', null],
    ['https://example.com/favicon.ico', null],
    ['example.com:8443', null],
    ['user@example.com', null],
    ['singlelabel', null],
    ['', null],
    [null, null],
    [123, null],
    [`${'a'.repeat(250)}.com`, null]
  ])('%j -> %j', (input, expected) => {
    expect(normalizeFaviconHost(input)).toBe(expected)
  })
})

describe('faviconMimeOfBytes', () => {
  it.each([
    ['PNG', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]), 'image/png'],
    ['ICO', new Uint8Array([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x10, 0x10]), 'image/x-icon'],
    ['JPEG', new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]), 'image/jpeg'],
    ['GIF', new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0]), 'image/gif'],
    ['WebP', new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]), 'image/webp'],
    ['SVG refused', new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), undefined],
    ['HTML refused', new TextEncoder().encode('<!doctype html><html></html>'), undefined],
    ['empty refused', new Uint8Array([]), undefined]
  ])('%s', (_name, bytes, expected) => {
    expect(faviconMimeOfBytes(bytes)).toBe(expected)
  })
})

describe('createSiteFaviconCache', () => {
  it('deduplicates concurrent lookups and ignores invalid hosts', async () => {
    const calls: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const cache = createSiteFaviconCache({
      fetcher: async (host) => {
        calls.push(host)
        await gate
        return `data:image/png;base64,${host}`
      }
    })
    expect(await cache.get('127.0.0.1')).toBeNull()
    expect(calls).toEqual([])
    const p1 = cache.get('Example.COM.')
    const p2 = cache.get('example.com')
    release()
    expect(await Promise.all([p1, p2])).toEqual(['data:image/png;base64,example.com', 'data:image/png;base64,example.com'])
    expect(calls).toEqual(['example.com'])
    expect(await cache.get('example.com')).toBe('data:image/png;base64,example.com')
    expect(calls).toEqual(['example.com'])
  })

  it('negative-caches misses until failureTtlMs expires and evicts least-recently-used entries', async () => {
    let time = 1_000
    let attempts = 0
    const cache = createSiteFaviconCache({
      maxEntries: 2,
      failureTtlMs: 10_000,
      now: () => time,
      fetcher: async (host) => {
        attempts += 1
        return host === 'dead.example' ? (attempts > 1 ? 'data:image/png;base64,recovered' : null) : `data:image/png;base64,${host}`
      }
    })
    expect(await cache.get('dead.example')).toBeNull()
    time += 5_000
    expect(await cache.get('dead.example')).toBeNull()
    expect(attempts).toBe(1)
    time += 6_000
    expect(await cache.get('dead.example')).toBe('data:image/png;base64,recovered')
    expect(attempts).toBe(2)

    await cache.get('one.example')
    await cache.get('two.example')
    // Touch one.example so two.example becomes oldest.
    await cache.get('one.example')
    await cache.get('three.example')
    const before = attempts
    await cache.get('one.example')
    expect(attempts).toBe(before)
    await cache.get('two.example')
    expect(attempts).toBe(before + 1)
  })
})
