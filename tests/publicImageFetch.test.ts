/**
 * The one fetcher for pictures from the web (`publicImageFetch`). Inputs, each a row below: the address (https, http,
 * another port, credentials), the DNS answer (public, private, mixed), the response (picture, not a picture, too large
 * declared or streamed, a refusal, a redirect to a public or a private address, too many redirects, a connection that
 * fails on one address).
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'
import * as dns from 'node:dns/promises'
import * as https from 'node:https'
import { publicImageFetch, WebPictureError } from '../src/mms/net-public/publicImageFetch'

vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }))
vi.mock('node:https', () => ({ request: vi.fn() }))

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 1)])

type Answer = { status: number; headers?: Record<string, string>; body?: Buffer[] }
/** Each request in turn gets the next answer; `asked` records the host, address and path each connected to. */
function serve(answers: Record<string, Answer>, resolve: Record<string, string[]> = {}) {
  const asked: Array<{ host: string; address: string; path: string; headers: Record<string, string> }> = []
  vi.mocked(dns.lookup).mockImplementation((async (host: string) => (resolve[host] ?? ['93.184.216.34']).map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))) as never)
  vi.mocked(https.request).mockImplementation(((options: any, callback: any) => {
    const req = new EventEmitter() as any
    req.destroy = (error?: Error) => { if (error) req.emit('error', error) }
    req.end = () => {
      let address = ''
      options.lookup(options.hostname, {}, (_error: unknown, pinned: string) => { address = pinned })
      asked.push({ host: options.hostname, address, path: options.path, headers: options.headers })
      const answer = answers[`${options.hostname}${options.path}`]
      if (!answer) { req.emit('error', new Error('ECONNREFUSED')); return }
      const res = new EventEmitter() as any
      res.statusCode = answer.status
      res.headers = answer.headers ?? {}
      // As Node's response does: closing it emits its own abort.
      res.destroy = vi.fn(() => res.emit('aborted'))
      callback(res)
      for (const chunk of answer.body ?? []) res.emit('data', chunk)
      res.emit('end')
    }
    return req
  }) as never)
  return asked
}

const code = async (promise: Promise<unknown>) => {
  try {
    await promise
    return 'ok'
  } catch (error) {
    return error instanceof WebPictureError ? error.code : `other: ${String(error)}`
  }
}

beforeEach(() => vi.clearAllMocks())

describe('publicImageFetch', () => {
  it('reads a picture over https, pinned to the checked address, with no cookie, credential or referrer', async () => {
    const asked = serve({ 'pics.example/a.png': { status: 200, body: [PNG] } })
    const picture = await publicImageFetch('https://pics.example/a.png')
    expect(picture.mimeType).toBe('image/png')
    expect(picture.bytes.equals(PNG)).toBe(true)
    expect(asked[0]!.address).toBe('93.184.216.34')
    expect(Object.keys(asked[0]!.headers).sort()).toEqual(['accept', 'host', 'user-agent'])
  })

  it.each([
    ['http://pics.example/a.png', 'not_https'],
    ['https://pics.example:8443/a.png', 'not_https'],
    ['https://me:secret@pics.example/a.png', 'not_https'],
    ['ftp://pics.example/a.png', 'not_https']
  ])('refuses %s before asking anything', async (address, expected) => {
    serve({})
    expect(await code(publicImageFetch(address))).toBe(expected)
    expect(dns.lookup).not.toHaveBeenCalled()
    expect(https.request).not.toHaveBeenCalled()
  })

  it.each([
    ['a private answer', ['10.0.0.5']],
    ['a loopback answer', ['127.0.0.1']],
    ['a link-local answer', ['169.254.169.254']],
    ['one private answer among public ones', ['93.184.216.34', '192.168.1.2']]
  ])('refuses %s without connecting', async (_label, addresses) => {
    serve({ 'pics.example/a.png': { status: 200, body: [PNG] } }, { 'pics.example': addresses })
    expect(await code(publicImageFetch('https://pics.example/a.png'))).toBe('blocked_address')
    expect(https.request).not.toHaveBeenCalled()
  })

  it('refuses a literal private address', async () => {
    serve({})
    expect(await code(publicImageFetch('https://192.168.0.1/a.png'))).toBe('blocked_address')
    expect(https.request).not.toHaveBeenCalled()
  })

  it('follows a redirect to a public address, checking it again', async () => {
    const asked = serve({
      'pics.example/a.png': { status: 302, headers: { location: 'https://cdn.example/b.png' } },
      'cdn.example/b.png': { status: 200, body: [PNG] }
    }, { 'cdn.example': ['151.101.1.1'] })
    expect((await publicImageFetch('https://pics.example/a.png')).mimeType).toBe('image/png')
    expect(asked.map((entry) => `${entry.host} ${entry.address}`)).toEqual(['pics.example 93.184.216.34', 'cdn.example 151.101.1.1'])
  })

  it.each([
    ['a private name', 'https://inside.example/x.png', { 'inside.example': ['10.1.2.3'] }, 'blocked_address'],
    ['a private address', 'https://169.254.169.254/latest', {}, 'blocked_address'],
    ['http', 'http://pics.example/x.png', {}, 'not_https']
  ])('refuses a redirect to %s without requesting it', async (_label, location, resolve, expected) => {
    const asked = serve({ 'pics.example/a.png': { status: 301, headers: { location } } }, resolve)
    expect(await code(publicImageFetch('https://pics.example/a.png'))).toBe(expected)
    expect(asked).toHaveLength(1)
  })

  it('gives up after three redirects', async () => {
    const answers: Record<string, Answer> = {}
    for (let hop = 0; hop < 5; hop++) answers[`pics.example/${hop}`] = { status: 302, headers: { location: `/${hop + 1}` } }
    const asked = serve(answers)
    expect(await code(publicImageFetch('https://pics.example/0'))).toBe('refused')
    expect(asked).toHaveLength(4)
  })

  it.each([
    ['an HTML page', { status: 200, body: [Buffer.from('<html><body>hello world</body></html>')] }, 'not_picture'],
    ['an SVG', { status: 200, body: [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')] }, 'not_picture'],
    ['a declared size over the cap', { status: 200, headers: { 'content-length': String(9 * 1024 * 1024) }, body: [PNG] }, 'too_large'],
    ['a streamed size over the cap', { status: 200, body: [PNG, Buffer.alloc(8 * 1024 * 1024)] }, 'too_large'],
    ['a refusal', { status: 403 }, 'refused']
  ])('refuses %s', async (_label, answer, expected) => {
    serve({ 'pics.example/a.png': answer as Answer })
    expect(await code(publicImageFetch('https://pics.example/a.png'))).toBe(expected)
  })

  it('tries the next checked address when one does not connect', async () => {
    const asked = serve({}, { 'pics.example': ['2606:4700::1111', '93.184.216.34'] })
    vi.mocked(https.request).mockImplementationOnce(((_options: any) => {
      const req = new EventEmitter() as any
      req.destroy = () => undefined
      req.end = () => req.emit('error', new Error('ENETUNREACH'))
      return req
    }) as never)
    vi.mocked(https.request).mockImplementation(((options: any, callback: any) => {
      const req = new EventEmitter() as any
      req.destroy = () => undefined
      req.end = () => {
        let address = ''
        options.lookup(options.hostname, {}, (_e: unknown, pinned: string) => { address = pinned })
        asked.push({ host: options.hostname, address, path: options.path, headers: options.headers })
        const res = new EventEmitter() as any
        res.statusCode = 200
        res.headers = {}
        callback(res)
        res.emit('data', PNG)
        res.emit('end')
      }
      return req
    }) as never)
    expect((await publicImageFetch('https://pics.example/a.png')).mimeType).toBe('image/png')
    expect(asked.at(-1)!.address).toBe('93.184.216.34')
  })
})
