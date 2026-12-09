/**
 * Revocable media leases for extension panels (design §5.5): the user-chosen local files one mounted panel view may
 * stream through `mousse-ext-media://`. MMS owns every path; Electron only ever names a lease and an asset id.
 *
 * Each registered file is pinned to the exact file it was when chosen (`dev`, `ino`, `size`, `mtimeMs`) and every read
 * re-checks that pin on the open handle, so a file swapped or edited behind the lease stops streaming instead of serving
 * other bytes. Revoking a lease (panel closed, extension disabled, profile switched) fails every later read and every
 * read still in flight.
 */
import { randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute } from 'node:path'

/** Largest piece one read returns. A longer request is answered short; the proxy reads on. */
export const EXTENSION_MEDIA_PIECE_MAX_BYTES = 256 * 1024
/** Most files one lease may hold. */
export const EXTENSION_MEDIA_MAX_ASSETS_PER_LEASE = 64

/** Media types a panel may stream, by file extension. Never SVG or HTML: those run script. */
const MEDIA_TYPES: Readonly<Record<string, string>> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.ogv': 'video/ogg',
  '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp'
}

/** The media type of a path, or undefined when it is not a streamable `video/*`, `audio/*` or `image/*` file. */
export function extensionMediaTypeOf(path: string): string | undefined {
  return MEDIA_TYPES[extname(path).toLowerCase()]
}

export type ExtensionMediaLeaseErrorCode = 'lease_unknown' | 'lease_revoked' | 'asset_unknown' | 'file_changed' | 'file_rejected' | 'invalid_range' | 'too_many_assets'

export class ExtensionMediaLeaseError extends Error {
  constructor(readonly code: ExtensionMediaLeaseErrorCode, message: string) {
    super(message)
    this.name = 'ExtensionMediaLeaseError'
  }
}

/** A file's identity as pinned when chosen. */
interface FileIdentity {
  dev: number
  ino: number
  size: number
  mtimeMs: number
}

interface MediaAsset extends FileIdentity {
  assetId: string
  /** The resolved real path; never leaves MMS. */
  path: string
  name: string
  mimeType: string
}

/** Who a media lease serves: its panel session, the extension generation it was minted for, and the view's owner. */
export interface ExtensionMediaLeaseOwner {
  sessionKey: string
  extensionId: string
  generation?: number
  ownerKind?: 'thread' | 'bot'
  ownerId?: string
}

/**
 * Whether a lease may still serve now, read synchronously on every step of a read: the extension's generation is still
 * the active one and the owner is still connected. A fence that says no (or throws) revokes the lease.
 */
export type ExtensionMediaLeaseFence = (lease: Readonly<ExtensionMediaLeaseOwner>) => boolean

interface MediaLease extends ExtensionMediaLeaseOwner {
  leaseId: string
  revoked: boolean
  assets: Map<string, MediaAsset>
  /** Reads in progress; revoking aborts them. */
  reads: Set<AbortController>
}

/** One registered file, as the panel sees it (the URL is built by Electron from its own lease token). */
export interface ExtensionMediaRegisteredAsset {
  assetId: string
  name: string
  mimeType: string
  size: number
}

/** One bounded read. `data` is base64. A `length` of 0 reads nothing and answers the file's size and type. */
export interface ExtensionMediaPieceResult {
  data: string
  /** Size of the whole file. */
  size: number
  mimeType: string
  mtimeMs: number
  /** Changes whenever the pinned identity would. */
  etag: string
}

export interface ExtensionMediaReadRequest {
  leaseId: string
  assetId: string
  offset: number
  length: number
}

const sameIdentity = (a: FileIdentity, b: FileIdentity): boolean => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs

/** `O_NOFOLLOW` where the platform has it: the pinned real path must not have become a link. */
const READ_FLAGS = fsConstants.O_RDONLY | (process.platform === 'win32' ? 0 : (fsConstants.O_NOFOLLOW ?? 0))

export class ExtensionMediaLeaseStore {
  private readonly leases = new Map<string, MediaLease>()
  private readonly newAssetId: () => string
  private fence?: ExtensionMediaLeaseFence

  constructor(options: { newAssetId?: () => string; fence?: ExtensionMediaLeaseFence } = {}) {
    this.newAssetId = options.newAssetId ?? (() => `a_${randomBytes(12).toString('base64url').replace(/[^A-Za-z0-9_-]/g, '')}`)
    this.fence = options.fence
  }

  /** Wires the live generation and owner check every read makes (`ExtensionMediaLeaseFence`). */
  setFence(fence: ExtensionMediaLeaseFence | undefined): void {
    this.fence = fence
  }

  /** Opens an empty lease for a panel attachment. Opening an id twice keeps the first (and its revocation). */
  openLease(leaseId: string, owner: ExtensionMediaLeaseOwner): void {
    if (this.leases.has(leaseId)) return
    this.leases.set(leaseId, {
      leaseId,
      sessionKey: owner.sessionKey,
      extensionId: owner.extensionId,
      ...(owner.generation !== undefined ? { generation: owner.generation } : {}),
      ...(owner.ownerKind ? { ownerKind: owner.ownerKind } : {}),
      ...(owner.ownerId ? { ownerId: owner.ownerId } : {}),
      revoked: false,
      assets: new Map(),
      reads: new Set()
    })
  }

  isActive(leaseId: string): boolean {
    const lease = this.leases.get(leaseId)
    return Boolean(lease && !lease.revoked && this.fenced(lease))
  }

  /** Whether the fence lets the lease serve now; one that says no (or throws) revokes it at once. */
  private fenced(lease: MediaLease): boolean {
    if (!this.fence) return true
    let ok = false
    try {
      ok = this.fence(lease) === true
    } catch {
      ok = false
    }
    if (!ok) this.revokeLease(lease.leaseId)
    return ok
  }

  private live(leaseId: string): MediaLease {
    const lease = this.leases.get(leaseId)
    if (!lease) throw new ExtensionMediaLeaseError('lease_unknown', 'The panel holds no media lease.')
    if (lease.revoked || !this.fenced(lease)) throw new ExtensionMediaLeaseError('lease_revoked', 'The media lease was revoked.')
    return lease
  }

  /**
   * Registers user-chosen files under a live lease. Each must be an absolute path to a regular file (after resolving
   * links) of a streamable media type. Pins each file's identity. All or nothing: one rejected file rejects the call.
   */
  async registerFiles(leaseId: string, paths: readonly string[]): Promise<ExtensionMediaRegisteredAsset[]> {
    const lease = this.live(leaseId)
    if (!Array.isArray(paths) || paths.length === 0) return []
    if (lease.assets.size + paths.length > EXTENSION_MEDIA_MAX_ASSETS_PER_LEASE) {
      throw new ExtensionMediaLeaseError('too_many_assets', `A panel may hold at most ${EXTENSION_MEDIA_MAX_ASSETS_PER_LEASE} media files.`)
    }
    const prepared: MediaAsset[] = []
    for (const raw of paths) {
      if (typeof raw !== 'string' || !raw || raw.includes('\0') || !isAbsolute(raw)) throw new ExtensionMediaLeaseError('file_rejected', 'Media files must be absolute paths.')
      let real: string
      try {
        real = await realpath(raw)
      } catch {
        throw new ExtensionMediaLeaseError('file_rejected', `${basename(raw)} could not be opened.`)
      }
      // The type is decided by the real file's name too, so a link named `.mp4` to a script is still refused.
      const mimeType = extensionMediaTypeOf(raw)
      if (!mimeType || extensionMediaTypeOf(real) !== mimeType) throw new ExtensionMediaLeaseError('file_rejected', `${basename(raw)} is not a video, audio or image file.`)
      const info = await stat(real, { bigint: false }).catch(() => undefined)
      if (!info?.isFile()) throw new ExtensionMediaLeaseError('file_rejected', `${basename(raw)} is not a regular file.`)
      prepared.push({ assetId: this.newAssetId(), path: real, name: basename(raw), mimeType, dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs })
    }
    // Revoked while the files were checked: nothing is registered.
    this.live(leaseId)
    for (const asset of prepared) lease.assets.set(asset.assetId, asset)
    return prepared.map(({ assetId, name, mimeType, size }) => ({ assetId, name, mimeType, size }))
  }

  /**
   * Reads at most `EXTENSION_MEDIA_PIECE_MAX_BYTES` from `offset`. Re-checks, on the open handle, that the lease lives
   * and the file is still the one pinned; a revocation during the read fails it.
   */
  async readMediaPiece(request: ExtensionMediaReadRequest): Promise<ExtensionMediaPieceResult> {
    const { offset, length } = request
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
      throw new ExtensionMediaLeaseError('invalid_range', 'The media range is not valid.')
    }
    const lease = this.live(request.leaseId)
    const asset = lease.assets.get(request.assetId)
    if (!asset) throw new ExtensionMediaLeaseError('asset_unknown', 'The panel holds no such media file.')
    const abort = new AbortController()
    lease.reads.add(abort)
    // Every step re-reads the lease, the extension's active generation and the owner's connection: a read admitted
    // before a disable or a bot's disconnect returns no bytes once either happened.
    const checkLive = (): void => {
      if (abort.signal.aborted || lease.revoked || !this.fenced(lease)) throw new ExtensionMediaLeaseError('lease_revoked', 'The media lease was revoked.')
    }
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      try {
        handle = await open(asset.path, READ_FLAGS)
      } catch {
        throw new ExtensionMediaLeaseError('file_changed', `${asset.name} is no longer available.`)
      }
      checkLive()
      const now = await handle.stat()
      if (!now.isFile() || !sameIdentity(asset, now)) throw new ExtensionMediaLeaseError('file_changed', `${asset.name} changed since it was chosen.`)
      if (offset > asset.size) throw new ExtensionMediaLeaseError('invalid_range', 'The media range starts past the end of the file.')
      const want = Math.min(length, EXTENSION_MEDIA_PIECE_MAX_BYTES, asset.size - offset)
      let data = Buffer.alloc(0)
      if (want > 0) {
        const buffer = Buffer.alloc(want)
        const { bytesRead } = await handle.read(buffer, 0, want, offset)
        data = buffer.subarray(0, bytesRead)
      }
      checkLive()
      // The file may have been rewritten in place while it was read.
      const after = await handle.stat()
      if (!sameIdentity(asset, after)) throw new ExtensionMediaLeaseError('file_changed', `${asset.name} changed while it was read.`)
      checkLive()
      return {
        data: data.toString('base64'),
        size: asset.size,
        mimeType: asset.mimeType,
        mtimeMs: asset.mtimeMs,
        etag: `"${asset.dev.toString(36)}-${asset.ino.toString(36)}-${asset.size.toString(36)}-${Math.trunc(asset.mtimeMs).toString(36)}"`
      }
    } finally {
      lease.reads.delete(abort)
      await handle?.close().catch(() => undefined)
    }
  }

  /** Revokes one lease now: every later read fails and every read in flight fails when it next checks. */
  revokeLease(leaseId: string): void {
    const lease = this.leases.get(leaseId)
    if (!lease) return
    lease.revoked = true
    for (const read of lease.reads) read.abort()
    lease.assets.clear()
  }

  /** Revokes every lease of one panel session. */
  revokeSession(sessionKey: string): void {
    for (const lease of this.leases.values()) if (lease.sessionKey === sessionKey) this.revokeLease(lease.leaseId)
  }

  /** Revokes every lease of an extension (disable, update, revoke, uninstall). */
  revokeExtension(extensionId: string): void {
    for (const lease of this.leases.values()) if (lease.extensionId === extensionId) this.revokeLease(lease.leaseId)
  }

  /** Forgets revoked leases (their ids stay refused until then). */
  prune(): void {
    for (const [leaseId, lease] of this.leases) if (lease.revoked && lease.reads.size === 0) this.leases.delete(leaseId)
  }

  revokeAll(): void {
    for (const leaseId of this.leases.keys()) this.revokeLease(leaseId)
  }
}
