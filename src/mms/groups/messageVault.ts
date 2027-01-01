import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import { join } from 'node:path'
import { atomicWriteFileNoFsyncSync, atomicWriteFileSync } from '../data/AtomicFs'
import { ensurePrivateDirectory } from '../data/privateAcl'
import { createSecretCodec, type SecretCodec } from '../providers/secretCodec'

const KEY_FILE = 'key'
const SEALED = /^[0-9a-f]{32}\.sealed$/
const DOMAIN = 'mousse-groups/message-cache/v1'
const NONCE_BYTES = 12
const TAG_BYTES = 16

/**
 * One encrypted folder for one account (`GroupMessageCache`, `KeptPictures`).
 *
 * - A random key encrypts each file with AES-256-GCM, bound to the account and to the file's name, so a changed,
 *   renamed or copied-in file does not open. File names are keyed hashes: they tell nothing about Groups.
 * - The key is saved only as the OS vault sealed it (DPAPI, Keychain or the Linux keyring, through `safeStorage`),
 *   together with the account it is for. For any other account the key is destroyed, and with it every file.
 * - Without an OS vault (`osProtected`) nothing is written and what is there is deleted: there is no plain form.
 *   Text is encrypted before it reaches the file system, so temporary files hold no message either.
 * - A file the system does not delete is made unreadable instead, by replacing the key.
 *
 * Nothing here throws: a file that cannot be read is deleted, and `write` answers whether it was kept.
 */
export class MessageVault {
  private key?: Buffer
  /** The account `key` is for. */
  private owner?: string
  private opened = false
  /** Files the system would not delete (another program held them): emptied where possible, and tried again. */
  private readonly undeleted = new Set<string>()

  constructor(
    private readonly root: string,
    private readonly codec: () => SecretCodec = createSecretCodec
  ) {
    // Anything else was left by an earlier form of this cache, which was not encrypted, or by a write cut short.
    for (const name of this.names()) if (name !== KEY_FILE && !SEALED.test(name)) this.remove(name)
  }

  /** Destroys what is kept for any account but this one. */
  claim(account: string): void {
    this.open()
    if (this.owner !== undefined && this.owner !== account) this.destroy()
  }

  /** Whether what is kept is this account's. */
  holds(account: string): boolean {
    this.open()
    return this.key !== undefined && this.owner === account
  }

  /** Every file that opens, oldest first. Any other is deleted. */
  readAll(): { id: string; text: string }[] {
    this.open()
    const found: { id: string; text: string; at: number }[] = []
    for (const name of this.names()) {
      if (name === KEY_FILE) continue
      const file = this.unseal(name)
      if (file) found.push(file)
      else this.remove(name)
    }
    return found.sort((a, b) => a.at - b.at)
  }

  /** One file, if it is there and opens. */
  read(id: string): string | undefined {
    this.open()
    return this.key && this.unseal(this.nameOf(id))?.text
  }

  /** Deletes every file but these. */
  only(ids: Iterable<string>): void {
    if (!this.key) return
    const kept = new Set([KEY_FILE, ...[...ids].map((id) => this.nameOf(id))])
    for (const name of this.names()) if (!kept.has(name)) this.remove(name)
  }

  /** Whether the text is on disk now, encrypted. Never while another account's files are here. */
  write(account: string, id: string, text: string): boolean {
    this.open()
    if (this.key && !this.protectedNow()) this.destroy()
    if (!this.key && !this.create(account)) return false
    if (this.owner !== account) return false
    try {
      const name = this.nameOf(id)
      atomicWriteFileNoFsyncSync(join(this.root, name), this.seal(name, JSON.stringify([id, text])), { mode: 0o600 })
      this.undeleted.delete(name)
      return true
    } catch {
      this.delete(id)
      return false
    }
  }

  /** Writes a file that is here again, for the account it is of. */
  rewrite(id: string, text: string): void {
    if (this.owner !== undefined) this.write(this.owner, id, text)
  }

  delete(id: string): void {
    if (this.key && !this.remove(this.nameOf(id))) this.replaceKey()
  }

  /** Forgets the key first, so what the system does not delete cannot be read. */
  destroy(): void {
    this.key?.fill(0)
    this.key = this.owner = undefined
    this.remove(KEY_FILE)
    for (const name of this.names()) this.remove(name)
  }

  /** Tries again what the system would not delete. */
  retry(): void {
    for (const name of [...this.undeleted]) this.remove(name)
  }

  /** Reads the saved key once. The OS vault is not asked while there is none. */
  private open(): void {
    if (this.opened) return
    this.opened = true
    let sealed: Buffer | undefined
    try {
      sealed = fs.readFileSync(join(this.root, KEY_FILE))
    } catch {
      // No key: whatever else is here cannot be read.
    }
    try {
      const codec = sealed && this.codec()
      const plain = sealed && codec?.osProtected?.() ? codec.decrypt(sealed) : null
      const saved = plain ? (JSON.parse(plain) as { v?: unknown; account?: unknown; key?: unknown }) : undefined
      const key = typeof saved?.key === 'string' ? Buffer.from(saved.key, 'base64') : undefined
      if (saved?.v === 1 && typeof saved.account === 'string' && key?.length === 32) {
        this.key = key
        this.owner = saved.account
        return
      }
    } catch {
      // Destroyed below, like any other key that does not open.
    }
    if (this.names().length) this.destroy()
  }

  /** The OS vault can go while Mousse runs, such as a keyring that stops. */
  private protectedNow(): boolean {
    try {
      return this.codec().osProtected?.() === true
    } catch {
      return false
    }
  }

  private create(account: string): boolean {
    const key = randomBytes(32)
    if (!this.saveKey(account, key)) return false
    this.key = key
    this.owner = account
    return true
  }

  private saveKey(account: string, key: Buffer): boolean {
    try {
      const codec = this.codec()
      if (!codec.osProtected?.()) return false
      const sealed = codec.encrypt(JSON.stringify({ v: 1, account, key: key.toString('base64') }))
      if (!sealed) return false
      ensurePrivateDirectory(this.root)
      atomicWriteFileSync(join(this.root, KEY_FILE), sealed, { mode: 0o600 })
      this.undeleted.delete(KEY_FILE)
      return true
    } catch {
      return false
    }
  }

  /** Moves the files that stay to a new key. The old key is gone, and a file still sealed with it is as good as deleted. */
  private replaceKey(): void {
    const account = this.owner!
    const kept = this.names().flatMap((name) => (this.undeleted.has(name) || name === KEY_FILE ? [] : (this.unseal(name) ?? [])))
    const old = this.key!
    const next = randomBytes(32)
    if (!this.saveKey(account, next)) return this.destroy()
    const stale = this.names().filter((name) => name !== KEY_FILE)
    this.key = next
    old.fill(0)
    for (const { id, text } of kept) this.write(account, id, text)
    for (const name of stale) this.remove(name)
  }

  private nameOf(id: string): string {
    return `${createHmac('sha256', this.key!).update(`${DOMAIN}/name\0${id}`).digest('hex').slice(0, 32)}.sealed`
  }

  private boundTo(name: string): Buffer {
    return Buffer.from(`${DOMAIN}\0${this.owner}\0${name}`)
  }

  private seal(name: string, text: string): Buffer {
    const nonce = randomBytes(NONCE_BYTES)
    const cipher = createCipheriv('aes-256-gcm', this.key!, nonce)
    cipher.setAAD(this.boundTo(name))
    return Buffer.concat([nonce, cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()])
  }

  private unseal(name: string): { id: string; text: string; at: number } | undefined {
    if (!this.key) return undefined
    const path = join(this.root, name)
    try {
      const { mtimeMs, size } = fs.statSync(path)
      if (size < NONCE_BYTES + TAG_BYTES || size > MAX_FILE_BYTES) return undefined
      const sealed = fs.readFileSync(path)
      const decipher = createDecipheriv('aes-256-gcm', this.key, sealed.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES })
      decipher.setAAD(this.boundTo(name))
      decipher.setAuthTag(sealed.subarray(-TAG_BYTES))
      const text = Buffer.concat([decipher.update(sealed.subarray(NONCE_BYTES, -TAG_BYTES)), decipher.final()]).toString('utf8')
      const [id, value] = JSON.parse(text) as [string, string]
      return this.nameOf(id) === name ? { id, text: value, at: mtimeMs } : undefined
    } catch {
      return undefined
    }
  }

  private names(folder = this.root): string[] {
    try {
      return fs.readdirSync(folder)
    } catch {
      return []
    }
  }

  /** Whether nothing readable is left of it. */
  private remove(name: string): boolean {
    const path = join(this.root, name)
    try {
      fs.rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 })
      this.undeleted.delete(name)
      return true
    } catch (error) {
      this.undeleted.add(name)
      console.warn('[groups] could not delete kept messages', { code: (error as NodeJS.ErrnoException).code })
      let emptied = true
      for (const file of this.filesIn(path)) {
        try {
          fs.truncateSync(file)
        } catch {
          emptied = false
        }
      }
      return emptied
    }
  }

  private filesIn(path: string): string[] {
    try {
      return fs.statSync(path).isDirectory() ? this.names(path).flatMap((name) => this.filesIn(join(path, name))) : [path]
    } catch {
      return [path]
    }
  }
}

/** Far above what one channel can take (`CACHED_CHANNEL_BYTES`, JSON and the envelope). */
const MAX_FILE_BYTES = 1024 * 1024
