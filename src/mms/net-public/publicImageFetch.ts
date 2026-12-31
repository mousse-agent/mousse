import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import * as https from 'node:https'
import { isPublicAddress } from './publicFetch'
import { imageTypeOfBytes } from '../../shared/replyImages'

/**
 * Reads one picture from the web for a chat: the only way the service fetches a picture a reply names. Every hop is
 * `https:` on port 443, with no credentials in the address, no cookies, no client certificate and no referrer; every
 * DNS answer must be public, and the connection is pinned to the address that was checked, so a rebinding answer finds
 * nothing. A redirect is a new hop with the same checks, a few at most, under one deadline for the whole read. The
 * body is read up to a cap and kept only when its first bytes are a PNG, JPEG, GIF or WebP (never SVG).
 *
 * A link's preview (`linkPreviews/`) is read by the same rules and, besides, only from the hosts it names
 * (`publicSiteRead`, and `publicImageFetch` with `allow`): a redirect anywhere else is refused.
 */

/** The largest picture kept from the web, the same cap as a picture in a bot's files folder. */
export const WEB_PICTURE_MAX_BYTES = 8 * 1024 * 1024
/** The whole read, every DNS answer and redirect included. */
export const WEB_PICTURE_TIMEOUT_MS = 15_000
/** Redirects followed before giving up. */
export const WEB_PICTURE_MAX_REDIRECTS = 3

/** Why a picture could not be read: a code for the chat's words, never the network's own text. */
export type WebPictureFailure = 'not_https' | 'blocked_address' | 'too_slow' | 'too_large' | 'not_picture' | 'refused' | 'unreachable'

export class WebPictureError extends Error {
  constructor(readonly code: WebPictureFailure, message: string) {
    super(message)
  }
}

export interface WebPicture { bytes: Buffer; mimeType: string }

/** The address of one hop, or a refusal: `https:` only, the default port, no user name or password. */
export function webPictureUrl(value: string, base?: URL): URL {
  let url: URL
  try {
    url = base ? new URL(value, base) : new URL(value)
  } catch {
    throw new WebPictureError('not_https', 'The picture address is not valid.')
  }
  if (url.protocol !== 'https:') throw new WebPictureError('not_https', 'Only https pictures load.')
  if (url.username || url.password) throw new WebPictureError('not_https', 'A picture address may not carry a user name or password.')
  if (url.port && url.port !== '443') throw new WebPictureError('not_https', 'Only pictures on the standard https port load.')
  url.hash = ''
  return url
}

class ConnectionFailure extends Error {}
type Hop = { kind: 'redirect'; location: string } | { kind: 'body'; bytes: Buffer }

interface ReadRules {
  accept: string
  maxBytes: number
  signal?: AbortSignal
  /** The hosts every hop must be on; absent, any public one. */
  allow?: (host: string) => boolean
  /** Told each piece as it comes (`size`: all so far): why to stop, or that what came is enough. */
  judge?: (piece: Buffer, size: number, soFar: () => Buffer) => WebPictureError | 'enough' | undefined
}

/** An AVIF picture by its first bytes. Only a link's preview takes one, and draws it again as WebP. */
const isAvif = (bytes: Buffer): boolean => /^ftypavi[fs]$/.test(bytes.toString('latin1', 4, 12))

/** Reads `value` as a picture, or throws a `WebPictureError`. `avif`: takes that type too. */
export async function publicImageFetch(value: string, options: { signal?: AbortSignal; maxBytes?: number; allow?: (host: string) => boolean; avif?: true } = {}): Promise<WebPicture> {
  const typeOf = (bytes: Buffer) => imageTypeOfBytes(bytes) ?? (options.avif && isAvif(bytes) ? 'image/avif' : undefined)
  const notPicture = () => new WebPictureError('not_picture', 'That address is not a PNG, JPEG, GIF or WebP picture.')
  let checked = false
  const { bytes } = await publicRead(value, {
    accept: 'image/png, image/jpeg, image/gif, image/webp',
    maxBytes: options.maxBytes ?? WEB_PICTURE_MAX_BYTES,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.allow ? { allow: options.allow } : {}),
    judge: (_piece, size, soFar) => {
      // Stop as soon as the first bytes say this is no picture a chat shows.
      if (checked || size < 12) return undefined
      checked = true
      return typeOf(soFar()) ? undefined : notPicture()
    }
  })
  const mimeType = typeOf(bytes)
  if (!mimeType) throw notPicture()
  return { bytes, mimeType }
}

/**
 * The start of a page or answer of one of the sites `allow` names, read until `enough` says its text has what is
 * wanted, or to its end; and the address it came from, after redirects. Throws a `WebPictureError`.
 */
export async function publicSiteRead(value: string, options: { allow: (host: string) => boolean; accept: string; maxBytes: number; enough?: (text: string) => boolean; signal?: AbortSignal }): Promise<{ text: string; url: string }> {
  const { enough } = options
  // What is looked for may lie across two pieces: each is read with the end of the one before.
  let tail = ''
  const { bytes, url } = await publicRead(value, {
    accept: options.accept, maxBytes: options.maxBytes, allow: options.allow, ...(options.signal ? { signal: options.signal } : {}),
    ...(enough ? { judge: (piece: Buffer) => {
      const text = tail + piece.toString('latin1')
      tail = text.slice(-256)
      return enough(text) ? 'enough' as const : undefined
    } } : {})
  })
  return { text: bytes.toString('utf8'), url }
}

async function publicRead(value: string, options: ReadRules): Promise<{ bytes: Buffer; url: string }> {
  const controller = new AbortController()
  const abort = () => controller.abort(new WebPictureError('unreachable', 'The read stopped.'))
  options.signal?.addEventListener('abort', abort, { once: true })
  if (options.signal?.aborted) abort()
  const timer = setTimeout(() => controller.abort(new WebPictureError('too_slow', 'The picture took too long.')), WEB_PICTURE_TIMEOUT_MS)
  const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true }))
  aborted.catch(() => {})
  try {
    let url = webPictureUrl(value)
    for (let hop = 0; ; hop++) {
      if (options.allow && !options.allow(url.hostname)) throw new WebPictureError('blocked_address', 'That address is on a site this is not read from.')
      const result = await Promise.race([readHop(url, controller.signal, options), aborted])
      if (result.kind === 'body') return { bytes: result.bytes, url: url.href }
      if (hop >= WEB_PICTURE_MAX_REDIRECTS) throw new WebPictureError('refused', 'The picture moved too many times.')
      url = webPictureUrl(result.location, url)
    }
  } catch (error) {
    if (controller.signal.aborted && controller.signal.reason instanceof WebPictureError) throw controller.signal.reason
    if (error instanceof WebPictureError) throw error
    throw new WebPictureError('unreachable', 'The picture could not be reached.')
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', abort)
  }
}

async function publicAddresses(hostname: string): Promise<Array<{ address: string; family: number }>> {
  const family = isIP(hostname)
  const addresses = family ? [{ address: hostname, family }] : await lookup(hostname, { all: true })
  // One private answer refuses the whole name: a rebinding server can't slip one in among public ones.
  if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new WebPictureError('blocked_address', 'The picture is on a private or local network address.')
  }
  return addresses
}

async function readHop(url: URL, signal: AbortSignal, rules: ReadRules): Promise<Hop> {
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const addresses = await publicAddresses(hostname)
  let lastError: unknown
  for (const pinned of addresses) {
    if (signal.aborted) throw signal.reason
    try {
      return await requestPinned(url, hostname, pinned, signal, rules)
    } catch (error) {
      if (!(error instanceof ConnectionFailure)) throw error
      lastError = error
    }
  }
  throw lastError instanceof Error ? new WebPictureError('unreachable', 'The picture could not be reached.') : lastError
}

function requestPinned(url: URL, hostname: string, pinned: { address: string; family: number }, signal: AbortSignal, { accept, maxBytes, judge }: ReadRules): Promise<Hop> {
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
        servername: isIP(hostname) ? undefined : hostname,
        headers: { host: url.host, 'user-agent': 'Mousse', accept },
        signal,
        lookup: (_host, _options, callback) => callback(null, pinned.address, pinned.family)
      },
      (res) => {
        responded = true
        const status = res.statusCode ?? 0
        if (status >= 300 && status < 400 && typeof res.headers.location === 'string') {
          resolve({ kind: 'redirect', location: res.headers.location })
          res.destroy()
          return
        }
        if (status < 200 || status >= 300) {
          reject(new WebPictureError('refused', `The picture's server answered ${status}.`))
          res.destroy()
          return
        }
        const declared = Number(res.headers['content-length'])
        if (Number.isFinite(declared) && declared > maxBytes) {
          reject(new WebPictureError('too_large', 'The picture is too large.'))
          res.destroy()
          return
        }
        const chunks: Buffer[] = []
        let size = 0
        // Why it stopped is settled first: closing the response emits its own abort, which must not win.
        const fail = (error: WebPictureError) => {
          reject(error)
          res.destroy()
          req.destroy()
        }
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > maxBytes) return fail(new WebPictureError('too_large', 'The picture is too large.'))
          chunks.push(chunk)
          const verdict = judge?.(chunk, size, () => Buffer.concat(chunks))
          if (verdict === 'enough') {
            resolve({ kind: 'body', bytes: Buffer.concat(chunks) })
            res.destroy()
          } else if (verdict) fail(verdict)
        })
        res.on('error', (error) => reject(signal.aborted ? signal.reason : error))
        res.on('aborted', () => reject(signal.aborted ? signal.reason : new WebPictureError('unreachable', 'The picture was cut off.')))
        res.on('end', () => resolve({ kind: 'body', bytes: Buffer.concat(chunks) }))
      }
    )
    req.on('error', (error) => reject(signal.aborted ? signal.reason : !responded ? new ConnectionFailure(error.message, { cause: error }) : error))
    req.end()
  })
}
