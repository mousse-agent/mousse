import { createCipheriv, createDecipheriv, createHash, randomBytes, type Hash } from 'node:crypto'
import * as fs from 'node:fs'
import { join } from 'node:path'
import { GROUP_FILE_CHUNK, isGroupFileName, isGroupFileSize, isGroupFileType, type GroupDraftFile, type GroupFileCalls } from '../../../shared/groupFiles'
import { atomicWriteFileSync } from '../../data/AtomicFs'
import { ensurePrivateDirectory } from '../../data/privateAcl'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { createSecretCodec, type SecretCodec } from '../../providers/secretCodec'

const NONCE_BYTES = 12
const TAG_BYTES = 16
const RECORD = NONCE_BYTES + GROUP_FILE_CHUNK + TAG_BYTES
const DATA = /^([0-9a-f]{32})\.data$/
const META = /^([0-9a-f]{32})\.sealed$/

/** What is kept of a whole file, sealed by the OS vault with the key of its bytes. */
type Meta = { v: 1; profile: string; owner: string; groupId: string; channelId: string; name: string; type: string; size: string; sha256: string; key: string }
type Entry = Omit<Meta, 'v' | 'profile' | 'sha256' | 'key'> & {
  key: Buffer
  /** Set once every byte is here. */
  sha256?: string
  received: number
  hash?: Hash
  /** The window (its connection) whose message box has it. */
  window?: string
  /** Its writes, one after the other. */
  tail: Promise<unknown>
}

const refusal = (code: string) => new DomainRpcError(code, 'Group request could not be completed')
const storage = (error: unknown) => {
  if (error instanceof DomainRpcError) return error
  console.warn('[groups] a file could not be kept', { code: (error as NodeJS.ErrnoException)?.code ?? 'vault' })
  return refusal('storage_unavailable')
}

/**
 * The files of messages that are written here and not sent yet.
 *
 * - The bytes come from the window in pieces and each is encrypted (AES-256-GCM, a key of the file's own) before it
 *   reaches the disk. The key, the name and whose file it is are sealed by the OS vault; without one (`osProtected`)
 *   nothing is taken. No path of this computer is asked for, kept or told.
 * - Each piece is bound to its file, its place and the file's size, so none can be swapped, moved or left out.
 * - A file ends with the message it is in (`remove`), with the window whose box it was in (`release`), or at the next
 *   start when no kept message names it.
 */
export class StagedFiles {
  private entries?: Map<string, Entry>

  constructor(
    private readonly root: string,
    private readonly profile: string,
    /** Whose Groups the client holds now. Undefined while that is not known. */
    private readonly owner: () => string | undefined,
    /** The files that kept messages name. Undefined while some of those can't be read: then none is deleted. */
    private readonly used: () => ReadonlySet<string> | undefined,
    private readonly codec: () => SecretCodec = createSecretCodec
  ) {}

  stage({ owner, groupId, channelId, name, type, size }: GroupFileCalls['groups.files.stage'][0], window: string): { fileId: string } {
    this.mine(owner)
    if (!this.vault()) throw refusal('unprotected')
    // First, so that what an earlier run left is not looked for among the new ones.
    const entries = this.load()
    const fileId = randomBytes(16).toString('hex')
    const entry: Entry = { owner, groupId, channelId, name, type, size, key: randomBytes(32), received: 0, hash: createHash('sha256'), window, tail: Promise.resolve() }
    try {
      ensurePrivateDirectory(this.root)
      fs.writeFileSync(this.data(fileId), '', { mode: 0o600, flag: 'wx' })
      if (size === '0') this.finish(fileId, entry)
    } catch (error) {
      this.unlink(fileId)
      throw storage(error)
    }
    entries.set(fileId, entry)
    return { fileId }
  }

  /** Takes the next piece. One that is here already is answered again: its first answer may have been lost. */
  write({ fileId, offset, data }: GroupFileCalls['groups.files.write'][0], window: string): Promise<GroupFileCalls['groups.files.write'][1]> {
    const entry = this.held(fileId, window)
    const bytes = Buffer.from(data, 'base64')
    const at = Number(offset)
    const size = Number(entry.size)
    if (at % GROUP_FILE_CHUNK || !bytes.length || bytes.length !== Math.min(GROUP_FILE_CHUNK, size - at)) throw refusal('invalid_request')
    const next = entry.tail.then(async () => {
      if (this.entries?.get(fileId) !== entry) throw refusal('not_found')
      if (at > entry.received) throw refusal('invalid_request')
      if (at === entry.received) {
        try {
          const file = await fs.promises.open(this.data(fileId), 'r+')
          try {
            const sealed = this.seal(fileId, entry, at / GROUP_FILE_CHUNK, bytes)
            const { bytesWritten } = await file.write(sealed, 0, sealed.length, (at / GROUP_FILE_CHUNK) * RECORD)
            if (bytesWritten !== sealed.length) throw new Error('short write')
            if (at + bytes.length === size) await file.sync()
          } finally {
            await file.close()
          }
          entry.hash!.update(bytes)
          entry.received += bytes.length
          if (entry.received === size) this.finish(fileId, entry)
        } catch (error) {
          // Half a file is no use, and what its hash has seen can't be taken back.
          this.remove([fileId])
          throw storage(error)
        }
        // It was taken out of the box meanwhile.
        if (this.entries?.get(fileId) !== entry) this.unlink(fileId)
      }
      return { offset: String(entry.received), complete: entry.sha256 !== undefined }
    })
    entry.tail = next.catch(() => undefined)
    return next
  }

  unstage(fileId: string, window: string): void {
    const entry = this.load().get(fileId)
    if (!entry || entry.window !== window || this.used()?.has(fileId)) return
    this.remove([fileId])
  }

  /** Whether a message of this window can name these files: whole, its own, and of that channel. */
  check(files: readonly GroupDraftFile[], place: { owner: string; groupId: string; channelId: string }): void {
    for (const file of files) this.whole(file, place)
  }

  /** Bytes of a whole file from `offset`, up to the end of the piece they are in. */
  async read(file: GroupDraftFile, place: { groupId: string; channelId: string }, offset: number): Promise<{ data: Buffer; sha256: string }> {
    const entry = this.whole(file, place)
    const size = Number(entry.size)
    const n = Math.floor(offset / GROUP_FILE_CHUNK)
    const length = Math.min(GROUP_FILE_CHUNK, size - n * GROUP_FILE_CHUNK)
    if (offset < 0 || offset >= size) throw refusal('invalid_request')
    const record = Buffer.alloc(NONCE_BYTES + length + TAG_BYTES)
    try {
      const handle = await fs.promises.open(this.data(file.fileId), 'r')
      try {
        const { bytesRead } = await handle.read(record, 0, record.length, n * RECORD)
        if (bytesRead !== record.length) throw new Error('short read')
      } finally {
        await handle.close()
      }
      return { data: this.unseal(file.fileId, entry, n, record).subarray(offset % GROUP_FILE_CHUNK), sha256: entry.sha256! }
    } catch (error) {
      throw storage(error)
    }
  }

  /** The hash of a whole file. */
  hashOf(file: GroupDraftFile, place: { groupId: string; channelId: string }): string {
    return this.whole(file, place).sha256!
  }

  /** Their message was confirmed or removed. */
  remove(fileIds: readonly string[]): void {
    for (const fileId of fileIds) {
      this.entries?.get(fileId)?.key.fill(0)
      this.entries?.delete(fileId)
      this.unlink(fileId)
    }
  }

  /** The window closed, and what was in its boxes with it. Files of a kept message stay. */
  release(window: string): void {
    const used = this.used()
    for (const [fileId, entry] of [...(this.entries ?? [])]) {
      if (entry.window !== window) continue
      entry.window = undefined
      if (used && !used.has(fileId)) this.remove([fileId])
    }
  }

  private whole({ fileId, name, type, size }: GroupDraftFile, place: { owner?: string; groupId: string; channelId: string }): Entry {
    const entry = this.load().get(fileId)
    if (!entry) throw refusal('file_missing')
    this.mine(entry.owner)
    if (place.owner !== undefined && place.owner !== entry.owner) throw refusal('stale_revision')
    if (entry.sha256 === undefined || entry.name !== name || entry.type !== type || entry.size !== size ||
        entry.groupId !== place.groupId || entry.channelId !== place.channelId) throw refusal('invalid_request')
    return entry
  }

  private held(fileId: string, window: string): Entry {
    const entry = this.load().get(fileId)
    if (!entry || entry.window !== window) throw refusal('not_found')
    this.mine(entry.owner)
    return entry
  }

  /** The account can have changed since the window was told whose Groups these are. */
  private mine(owner: string): void {
    const now = this.owner()
    if (now === undefined) throw refusal('unavailable')
    if (now !== owner) throw refusal('stale_revision')
  }

  private finish(fileId: string, entry: Entry): void {
    const { owner, groupId, channelId, name, type, size, key } = entry
    const sha256 = entry.hash!.digest('hex')
    const meta: Meta = { v: 1, profile: this.profile, owner, groupId, channelId, name, type, size, sha256, key: key.toString('base64') }
    const sealed = this.vault()?.encrypt(JSON.stringify(meta))
    if (!sealed) throw new Error('not encrypted')
    atomicWriteFileSync(this.meta(fileId), sealed, { mode: 0o600 })
    entry.sha256 = sha256
    entry.hash = undefined
  }

  /** Reads the folder once. What no kept message names was in a box of a run that is over. */
  private load(): Map<string, Entry> {
    if (this.entries) return this.entries
    const entries = (this.entries = new Map<string, Entry>())
    let names: string[] = []
    try {
      names = fs.readdirSync(this.root)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.entries = undefined
        throw refusal('storage_unavailable')
      }
    }
    if (!names.length) return entries
    const used = this.used()
    const codec = this.vault()
    for (const name of names) {
      const fileId = (META.exec(name) ?? DATA.exec(name))?.[1]
      if (!fileId || entries.has(fileId)) continue
      if (used && !used.has(fileId)) this.unlink(fileId)
      else {
        const entry = codec && this.open(codec, fileId)
        if (entry) entries.set(fileId, entry)
      }
    }
    // The keyring can open later: what did not open now is looked at again.
    if (!codec) this.entries = undefined
    return entries
  }

  private open(codec: SecretCodec, fileId: string): Entry | undefined {
    try {
      const meta = JSON.parse(codec.decrypt(fs.readFileSync(this.meta(fileId))) ?? 'null') as Meta | null
      const key = Buffer.from(meta?.key ?? '', 'base64')
      if (meta?.v !== 1 || meta.profile !== this.profile || key.length !== 32 || !isGroupFileName(meta.name) || !isGroupFileType(meta.type) || !isGroupFileSize(meta.size)) return undefined
      const { owner, groupId, channelId, name, type, size, sha256 } = meta
      return { owner, groupId, channelId, name, type, size, sha256, key, received: Number(size), tail: Promise.resolve() }
    } catch {
      return undefined
    }
  }

  private vault(): SecretCodec | undefined {
    try {
      const codec = this.codec()
      return codec.osProtected?.() ? codec : undefined
    } catch {
      return undefined
    }
  }

  private boundTo(fileId: string, { size }: Entry, n: number): Buffer {
    return Buffer.from(`mousse-groups/staged-file/v1\0${this.profile}\0${fileId}\0${size}\0${n}`)
  }

  private seal(fileId: string, entry: Entry, n: number, bytes: Buffer): Buffer {
    const nonce = randomBytes(NONCE_BYTES)
    const cipher = createCipheriv('aes-256-gcm', entry.key, nonce)
    cipher.setAAD(this.boundTo(fileId, entry, n))
    return Buffer.concat([nonce, cipher.update(bytes), cipher.final(), cipher.getAuthTag()])
  }

  private unseal(fileId: string, entry: Entry, n: number, record: Buffer): Buffer {
    const decipher = createDecipheriv('aes-256-gcm', entry.key, record.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES })
    decipher.setAAD(this.boundTo(fileId, entry, n))
    decipher.setAuthTag(record.subarray(-TAG_BYTES))
    return Buffer.concat([decipher.update(record.subarray(NONCE_BYTES, -TAG_BYTES)), decipher.final()])
  }

  private unlink(fileId: string): void {
    for (const path of [this.meta(fileId), this.data(fileId)]) {
      try {
        fs.rmSync(path, { force: true, maxRetries: 3, retryDelay: 20 })
      } catch (error) {
        // Without the other half it can't be read, and the next start tries again.
        console.warn('[groups] a file could not be deleted', { code: (error as NodeJS.ErrnoException).code })
      }
    }
  }

  private data(fileId: string): string {
    return join(this.root, `${fileId}.data`)
  }

  private meta(fileId: string): string {
    return join(this.root, `${fileId}.sealed`)
  }
}
