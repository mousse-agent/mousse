import { dialog, type BrowserWindow, type OpenDialogOptions, type OpenDialogReturnValue, type Session } from 'electron'

/** The native open dialog, attached to a window. */
export type OpenDialogFn = (window: BrowserWindow, options: OpenDialogOptions) => Promise<OpenDialogReturnValue>
import { parseByteRange } from '../ipc/mediaStream'

/** The scheme extension panels stream user-chosen media through. Hosts are lease tokens, paths are asset ids. */
export const EXTENSION_MEDIA_SCHEME = 'mousse-ext-media'

/** Bytes pulled per `extensions.panel.readMediaPiece` request. */
export const EXTENSION_MEDIA_CHUNK_BYTES = 1024 * 1024

/** One bounded read of a media lease's file, as MMS answers it. `data` is base64. */
export interface ExtensionMediaPiece {
  data: string
  /** Size of the whole file; a change between reads ends the stream. */
  size: number
  mimeType: string
  mtimeMs?: number
}

/** What the proxy knows about the lease a request's host names. Electron keeps no path: MMS owns the file. */
export interface ExtensionMediaLease {
  leaseId: string
}

export interface ExtensionMediaReadParams {
  leaseId: string
  assetId: string
  offset: number
  length: number
}

/**
 * Reads a piece through MMS (`extensions.panel.readMediaPiece`). A `length` of 0 reads nothing and answers the file's
 * size and type. The read must give up when `signal` aborts.
 */
export type ExtensionMediaReader<L extends ExtensionMediaLease> = (
  params: ExtensionMediaReadParams,
  lease: L,
  signal: AbortSignal
) => Promise<ExtensionMediaPiece>

export interface ExtensionMediaPickOptions {
  accept?: string[]
  multiple?: boolean
}

const NO_STORE = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
const ASSET_ID = /^[A-Za-z0-9_-]{1,128}$/
const MEDIA_MIME = /^(video|audio|image)\/[a-z0-9.+-]{1,64}$/

/** The lease token (host) and asset id (single path segment) of a `mousse-ext-media://` URL, or null. */
export function parseExtensionMediaUrl(url: string): { token: string; assetId: string } | null {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== `${EXTENSION_MEDIA_SCHEME}:`) return null
    const assetId = parsed.pathname.replace(/^\//, '')
    if (!parsed.hostname || !ASSET_ID.test(assetId) || parsed.search || parsed.username || parsed.password) return null
    return { token: parsed.hostname, assetId }
  } catch {
    return null
  }
}

class LeaseRevokedError extends Error {
  constructor() {
    super('The media lease was revoked')
  }
}

/** Waits for `promise`, but rejects at once when `signal` aborts (the read itself is left to finish and is ignored). */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new LeaseRevokedError())
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new LeaseRevokedError())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

/** Native dialog filters for a panel's `accept` list (`video/*`, `audio/mp4`, `.srt`). Unknown entries add nothing. */
export function mediaDialogFilters(accept: readonly string[] | undefined): NonNullable<OpenDialogOptions['filters']> {
  const families: Record<string, string[]> = {
    video: ['mp4', 'm4v', 'mov', 'webm', 'mkv', 'ogv'],
    audio: ['mp3', 'm4a', 'aac', 'wav', 'ogg', 'oga', 'opus', 'flac', 'weba'],
    image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp']
  }
  const extensions = new Set<string>()
  for (const raw of (accept ?? []).slice(0, 32)) {
    const entry = String(raw).trim().toLowerCase()
    const family = /^(video|audio|image)\/\*$/.exec(entry)?.[1]
    if (family) families[family]!.forEach((value) => extensions.add(value))
    else if (/^\.[a-z0-9]{1,10}$/.test(entry)) extensions.add(entry.slice(1))
    else if (/^(video|audio|image)\/[a-z0-9]{1,16}$/.test(entry)) extensions.add(entry.split('/')[1]!)
  }
  return extensions.size ? [{ name: 'Media', extensions: [...extensions] }] : []
}

/**
 * Serves `mousse-ext-media://<leaseToken>/<assetId>` for extension panels: byte ranges (`206`/`416`) pulled in bounded
 * chunks from MMS under the panel's live lease. It holds no file paths and no state beyond the reads in flight, which
 * it tracks per lease so revoking a lease ends every response of it at once.
 */
export class ExtensionMediaProxy<L extends ExtensionMediaLease = ExtensionMediaLease> {
  private readonly inFlight = new Map<string, Set<AbortController>>()

  constructor(
    private readonly read: ExtensionMediaReader<L>,
    private readonly chunkBytes = EXTENSION_MEDIA_CHUNK_BYTES,
    private readonly showOpenDialog: OpenDialogFn = (window, options) => dialog.showOpenDialog(window, options)
  ) {}

  /** Responses of `leaseId` still sending. */
  activeReads(leaseId: string): number {
    return this.inFlight.get(leaseId)?.size ?? 0
  }

  /** Ends every response of the lease now: pending reads reject and open streams error. */
  revokeLease(leaseId: string): void {
    const controllers = this.inFlight.get(leaseId)
    if (!controllers) return
    this.inFlight.delete(leaseId)
    for (const controller of controllers) controller.abort()
  }

  /** Serves `mousse-ext-media://` on a slot session whose current lease grants media; `resolve` maps a host to it. */
  attach(target: Session, resolve: (token: string) => L | null): void {
    if (target.protocol.isProtocolHandled(EXTENSION_MEDIA_SCHEME)) target.protocol.unhandle(EXTENSION_MEDIA_SCHEME)
    target.protocol.handle(EXTENSION_MEDIA_SCHEME, (request) => {
      const parsed = parseExtensionMediaUrl(request.url)
      return this.handleRequest(request, parsed ? resolve(parsed.token) : null)
    })
  }

  detach(target: Session): void {
    if (target.protocol.isProtocolHandled(EXTENSION_MEDIA_SCHEME)) target.protocol.unhandle(EXTENSION_MEDIA_SCHEME)
  }

  async handleRequest(request: Request, lease: L | null): Promise<Response> {
    if (request.method !== 'GET' && request.method !== 'HEAD')
      return new Response(null, { status: 405, headers: { ...NO_STORE, Allow: 'GET, HEAD' } })
    const parsed = parseExtensionMediaUrl(request.url)
    if (!parsed || !lease) return new Response(null, { status: 404, headers: NO_STORE })

    const abort = new AbortController()
    const controllers = this.inFlight.get(lease.leaseId) ?? new Set<AbortController>()
    this.inFlight.set(lease.leaseId, controllers)
    controllers.add(abort)
    const finish = () => {
      controllers.delete(abort)
      if (!controllers.size && this.inFlight.get(lease.leaseId) === controllers) this.inFlight.delete(lease.leaseId)
      request.signal?.removeEventListener('abort', onPlayerGone)
    }
    // The player went away: stop reading for it.
    const onPlayerGone = () => {
      abort.abort()
      finish()
    }
    request.signal?.addEventListener('abort', onPlayerGone, { once: true })

    let info: ExtensionMediaPiece
    try {
      info = await abortable(this.read({ leaseId: lease.leaseId, assetId: parsed.assetId, offset: 0, length: 0 }, lease, abort.signal), abort.signal)
    } catch {
      finish()
      return new Response(null, { status: abort.signal.aborted ? 410 : 404, headers: NO_STORE })
    }
    const size = Number.isSafeInteger(info.size) && info.size >= 0 ? info.size : -1
    if (size < 0) {
      finish()
      return new Response(null, { status: 502, headers: NO_STORE })
    }
    const mimeType = MEDIA_MIME.test(info.mimeType) ? info.mimeType : 'application/octet-stream'
    const range = parseByteRange(request.headers.get('range'), size)
    if (range.kind === 'invalid') {
      finish()
      return new Response(null, { status: 416, headers: { ...NO_STORE, 'Content-Range': `bytes */${size}`, 'Accept-Ranges': 'bytes' } })
    }
    const start = range.kind === 'partial' ? range.start : 0
    const end = range.kind === 'partial' ? range.end : Math.max(0, size - 1)
    const contentLength = size === 0 ? 0 : end - start + 1
    const status = range.kind === 'partial' ? 206 : 200
    const headers: Record<string, string> = {
      ...NO_STORE,
      'Content-Type': mimeType,
      'Accept-Ranges': 'bytes',
      'Content-Length': String(contentLength),
      'Cross-Origin-Resource-Policy': 'same-origin'
    }
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`
    if (request.method === 'HEAD' || contentLength === 0) {
      finish()
      return new Response(null, { status, headers })
    }

    const read = this.read
    const chunkBytes = this.chunkBytes
    const limit = end + 1
    let cursor = start
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        // Revoked while nothing is being read: the stream still ends now, not at the player's next pull.
        abort.signal.addEventListener(
          'abort',
          () => {
            finish()
            try {
              controller.error(new LeaseRevokedError())
            } catch {
              /* Already closed. */
            }
          },
          { once: true }
        )
      },
      async pull(controller) {
        if (abort.signal.aborted) return
        if (cursor >= limit) {
          finish()
          controller.close()
          return
        }
        try {
          const length = Math.min(chunkBytes, limit - cursor)
          const piece = await abortable(read({ leaseId: lease.leaseId, assetId: parsed.assetId, offset: cursor, length }, lease, abort.signal), abort.signal)
          if (abort.signal.aborted) return
          if (piece.size !== size || (info.mtimeMs !== undefined && piece.mtimeMs !== info.mtimeMs)) {
            finish()
            controller.error(new Error('The file changed while streaming'))
            return
          }
          const bytes = Buffer.from(piece.data, 'base64')
          if (bytes.length === 0) {
            finish()
            controller.error(new Error('The file ended early'))
            return
          }
          const slice = bytes.length > limit - cursor ? bytes.subarray(0, limit - cursor) : bytes
          cursor += slice.length
          controller.enqueue(new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength))
          if (cursor >= limit) {
            finish()
            controller.close()
          }
        } catch (error) {
          finish()
          if (!abort.signal.aborted) controller.error(error)
        }
      },
      cancel() {
        abort.abort()
        finish()
      }
    })
    return new Response(stream, { status, headers })
  }

  /**
   * The native file dialog for a panel's `media.pickFiles`. The caller has already checked the panel's lease grants
   * media and that a user gesture asked for it. Returns the chosen paths (empty when cancelled) for MMS to lease.
   */
  async pickMediaFiles(owner: BrowserWindow, options: ExtensionMediaPickOptions = {}): Promise<string[]> {
    const result = await this.showOpenDialog(owner, {
      title: 'Choose media',
      properties: options.multiple ? ['openFile', 'multiSelections'] : ['openFile'],
      filters: mediaDialogFilters(options.accept)
    })
    if (result.canceled) return []
    return result.filePaths.slice(0, options.multiple ? 32 : 1)
  }
}
