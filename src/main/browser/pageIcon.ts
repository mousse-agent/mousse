import type { Session } from 'electron'
import { refusedAddress } from '../../mms/bots/sandbox/connectProxy'

/** The largest icon kept: it travels to the window with every change of the thread's tabs. */
const MAX_ICON_BYTES = 48 * 1024
const ICON_TIMEOUT_MS = 5000
/** How many of a page's icons are tried before the tab keeps the plain globe. */
const MAX_TRIES = 3
const IMAGE_TYPE = /^image\/[a-z0-9.+-]+$/i

type IconSession = Pick<Session, 'fetch' | 'resolveHost'>

/**
 * Whether main may ask for an icon the page named. The browser's own limits on what a page reaches (local network
 * addresses above all) do not hold for main's requests, so a page gets only its own site or a public one. A name could
 * still change its address after the check; over HTTPS that ends in a failed handshake, as a private server has no
 * certificate for the name, so it is sent no request and the page learns nothing.
 */
async function mayFetch(session: IconSession, url: URL, pageOrigin: string): Promise<boolean> {
  if (url.origin === pageOrigin) return true
  if (url.protocol !== 'https:') return false
  const { endpoints } = await session.resolveHost(url.hostname)
  return endpoints.length > 0 && endpoints.every(({ address }) => !refusedAddress(address))
}

/**
 * The icon of a page of `pageOrigin` as an image `data:` address, read through the page's own session from the first of
 * `urls` that answers with a small enough image. A redirect is not followed: it could lead anywhere. Never decoded here;
 * the window draws it as a picture, where an SVG runs no scripts.
 */
export async function pageIcon(session: IconSession, urls: readonly string[], pageOrigin: string): Promise<string | undefined> {
  for (const url of urls.slice(0, MAX_TRIES)) {
    if (/^data:image\//i.test(url)) {
      if (url.length <= MAX_ICON_BYTES) return url
      continue
    }
    if (!/^https?:\/\//i.test(url)) continue
    try {
      if (!await mayFetch(session, new URL(url), pageOrigin)) continue
      const response = await session.fetch(url, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(ICON_TIMEOUT_MS) })
      const type = (response.headers.get('content-type') ?? '').split(';')[0]!.trim()
      if (!response.ok || !IMAGE_TYPE.test(type) || !response.body) {
        await response.body?.cancel()
        continue
      }
      const bytes = await readUpTo(response.body, MAX_ICON_BYTES)
      if (bytes?.length) return `data:${type};base64,${bytes.toString('base64')}`
    } catch { /* unreachable or too slow: the next one, else the globe */ }
  }
  return undefined
}

async function readUpTo(body: ReadableStream<Uint8Array>, max: number): Promise<Buffer | undefined> {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return Buffer.concat(chunks)
    size += value.byteLength
    if (size > max) {
      await reader.cancel()
      return undefined
    }
    chunks.push(value)
  }
}
