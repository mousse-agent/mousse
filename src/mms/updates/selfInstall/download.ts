import { createHash } from 'node:crypto'
import { createWriteStream, type WriteStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import { get as httpGet, type IncomingMessage } from 'node:http'
import { get as httpsGet } from 'node:https'
import { pipeline } from 'node:stream/promises'
import { allowedUrl } from './releaseAssets'

/** A failed download, with a reason a person can act on. `missing`: the release has no such file. */
export class DownloadError extends Error {
  constructor(
    message: string,
    readonly missing = false
  ) {
    super(message)
    this.name = 'DownloadError'
  }
}

const MAX_REDIRECTS = 5
const USER_AGENT = 'mousse-self-update'
/** No byte for this long ends the download. */
const IDLE_MS = 60_000

function request(url: string, signal?: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const get = target.protocol === 'https:' ? httpsGet : httpGet
    const req = get(target, { headers: { 'user-agent': USER_AGENT, accept: '*/*' }, signal, timeout: IDLE_MS }, resolve)
    req.once('error', reject)
    req.once('timeout', () => req.destroy(new Error('no answer')))
  })
}

/**
 * GET `url`, following redirects only to addresses `allowedUrl` takes. Node's `http` and `https` streams, not
 * `fetch`: a `fetch` body paused by a failing write can end in an exception nothing catches (undici's parser asserts
 * it is not paused when the socket ends), which would end the service.
 */
async function open(url: string, signal?: AbortSignal): Promise<IncomingMessage> {
  let next = url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!allowedUrl(next)) throw new DownloadError(`Refused to download from ${new URL(next).origin}: only HTTPS is used.`)
    let response: IncomingMessage
    try {
      response = await request(next, signal)
    } catch (error) {
      if (signal?.aborted) throw new DownloadError('Cancelled.')
      throw new DownloadError(`Could not reach ${new URL(next).host}: ${error instanceof Error ? error.message : String(error)}`)
    }
    const status = response.statusCode ?? 0
    if (status >= 300 && status < 400) {
      const location = response.headers.location
      response.destroy()
      if (!location) throw new DownloadError(`${new URL(next).host} answered a redirect with no address.`)
      next = new URL(location, next).toString()
      continue
    }
    if (status === 404) {
      response.destroy()
      throw new DownloadError(`${url.split('/').pop()} is not in that release.`, true)
    }
    if (status < 200 || status >= 300) {
      response.destroy()
      throw new DownloadError(`${new URL(next).host} answered ${status}.`)
    }
    return response
  }
  throw new DownloadError('Too many redirects.')
}

/** A new file only this user reads, that must not exist yet. */
function openFile(path: string): WriteStream {
  return createWriteStream(path, { flags: 'wx', mode: 0o600 })
}

/** A small text file (a checksum list, the release list), at most `maxBytes`. */
export async function fetchText(url: string, maxBytes: number, signal?: AbortSignal): Promise<string> {
  const response = await open(url, signal)
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of response as AsyncIterable<Buffer>) {
      size += chunk.byteLength
      if (size > maxBytes) throw new DownloadError(`${url.split('/').pop()} is larger than expected.`)
      chunks.push(chunk)
    }
  } catch (error) {
    response.destroy()
    if (error instanceof DownloadError) throw error
    throw new DownloadError(`The download failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Downloads `url` to `destination` (a new file, private to this user) and checks its SHA-256 against `sha256` while
 * it arrives. A mismatch, a file larger than `maxBytes`, a failed write or a cancel removes what was written.
 */
export async function downloadVerified(input: {
  url: string
  destination: string
  sha256: string
  maxBytes: number
  signal?: AbortSignal
  onProgress?: (percent: number) => void
  /** Opens the file written (tests stand in a disk that fails). */
  openFile?: (path: string) => WriteStream
}): Promise<{ bytes: number }> {
  const response = await open(input.url, input.signal)
  const total = Number(response.headers['content-length']) || 0
  if (total > input.maxBytes) {
    response.destroy()
    throw new DownloadError(`The release file is larger than expected (${total} bytes).`)
  }
  const hash = createHash('sha256')
  let bytes = 0
  let reported = -1
  const counted = async function* (source: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
    for await (const chunk of source) {
      bytes += chunk.byteLength
      if (bytes > input.maxBytes) throw new DownloadError('The release file is larger than expected.')
      hash.update(chunk)
      if (total && input.onProgress) {
        const percent = Math.min(99, Math.floor((bytes / total) * 100))
        if (percent !== reported) input.onProgress((reported = percent))
      }
      yield chunk
    }
  }
  try {
    // One pipeline owns the response and the file for their whole life: a failure to open or write the file (a full
    // disk) rejects here and destroys the response, never an unhandled stream error.
    await pipeline(response, counted, (input.openFile ?? openFile)(input.destination), ...(input.signal ? [{ signal: input.signal }] : []))
    if (total && bytes !== total) throw new DownloadError('The download ended early.')
    const actual = hash.digest('hex')
    if (actual !== input.sha256.toLowerCase())
      throw new DownloadError(`Checksum mismatch: the file does not match the release's SHA256SUMS (got ${actual.slice(0, 12)}…).`)
    input.onProgress?.(100)
    return { bytes }
  } catch (error) {
    response.destroy()
    await rm(input.destination, { force: true }).catch(() => undefined)
    if (input.signal?.aborted) throw new DownloadError('Cancelled.')
    if (error instanceof DownloadError) throw error
    throw new DownloadError(`The download failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}
