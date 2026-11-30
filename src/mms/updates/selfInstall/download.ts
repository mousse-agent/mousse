import { createHash } from 'node:crypto'
import { createWriteStream, type WriteStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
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

/** GET `url`, following redirects only to addresses `allowedUrl` takes. */
async function get(url: string, signal?: AbortSignal): Promise<Response> {
  let next = url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!allowedUrl(next)) throw new DownloadError(`Refused to download from ${new URL(next).origin}: only HTTPS is used.`)
    let response: Response
    try {
      response = await fetch(next, { redirect: 'manual', signal, headers: { 'user-agent': USER_AGENT, accept: '*/*' } })
    } catch (error) {
      if (signal?.aborted) throw new DownloadError('Cancelled.')
      throw new DownloadError(`Could not reach ${new URL(next).host}: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      await response.body?.cancel().catch(() => undefined)
      if (!location) throw new DownloadError(`${new URL(next).host} answered a redirect with no address.`)
      next = new URL(location, next).toString()
      continue
    }
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined)
      throw new DownloadError(`${url.split('/').pop()} is not in that release.`, true)
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new DownloadError(`${new URL(next).host} answered ${response.status}.`)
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
  const response = await get(url, signal)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength
    if (size > maxBytes) throw new DownloadError(`${url.split('/').pop()} is larger than expected.`)
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Downloads `url` to `destination` (a new file, private to this user) and checks its SHA-256 against `sha256` while
 * it arrives. A mismatch, a file larger than `maxBytes` or a cancel removes what was written.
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
  const response = await get(input.url, input.signal)
  const total = Number(response.headers.get('content-length')) || 0
  if (total > input.maxBytes) {
    await response.body?.cancel().catch(() => undefined)
    throw new DownloadError(`The release file is larger than expected (${total} bytes).`)
  }
  const hash = createHash('sha256')
  let bytes = 0
  let reported = -1
  // One pipeline owns the file for its whole life: a failure to open or write it (a full disk) rejects here, never
  // as an unhandled stream error, and the response is cancelled with it.
  const counted = async function* (source: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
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
    await pipeline(
      Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>),
      counted,
      (input.openFile ?? openFile)(input.destination),
      ...(input.signal ? [{ signal: input.signal }] : [])
    )
    if (total && bytes !== total) throw new DownloadError('The download ended early.')
    const actual = hash.digest('hex')
    if (actual !== input.sha256.toLowerCase())
      throw new DownloadError(`Checksum mismatch: the file does not match the release's SHA256SUMS (got ${actual.slice(0, 12)}…).`)
    input.onProgress?.(100)
    return { bytes }
  } catch (error) {
    await response.body?.cancel().catch(() => undefined)
    await rm(input.destination, { force: true }).catch(() => undefined)
    if (input.signal?.aborted) throw new DownloadError('Cancelled.')
    if (error instanceof DownloadError) throw error
    throw new DownloadError(`The download failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}
