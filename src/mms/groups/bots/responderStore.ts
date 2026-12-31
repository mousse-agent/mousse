import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { join } from 'node:path'
import { atomicWriteFileSync, fsyncDirectorySync } from '../../data/AtomicFs'
import { ensurePrivateDirectory } from '../../data/privateAcl'
import type { SecretCodec } from '../../providers/secretCodec'
import { refusal, validKept, type Kept } from './responderWire'

const FILE = /^[0-9a-f]{32}\.sealed$/
const digest = (text: string) => createHash('sha256').update(text).digest('hex')

/**
 * The bots this computer runs in Groups, each in a file of its own that only the OS vault opens. Without a vault nothing
 * is written. A file that can't be read now stays where it is, and is tried again.
 */
export class ResponderStore {
  constructor(
    private readonly root: string,
    private readonly profile: string,
    private readonly codec: () => SecretCodec
  ) {}

  /** The bots of this account. Throws when the folder or the vault can't be read: that is not the same as no bots. */
  load(account: string): Kept[] {
    const names = this.names()
    if (!names.length) return []
    const codec = this.vault()
    if (!codec) throw refusal('storage_unavailable')
    return names.flatMap((name) => {
      const kept = this.read(codec, name)
      if (!kept) console.warn('[groups] a bot kept on this computer can not be read now')
      return kept?.account === account ? [kept] : []
    })
  }

  save(kept: Kept): void {
    const codec = this.vault()
    if (!codec) throw refusal('unprotected')
    const text = JSON.stringify(kept)
    try {
      const sealed = codec.encrypt(JSON.stringify([digest(text), text]))
      if (!sealed) throw new Error('not encrypted')
      ensurePrivateDirectory(this.root)
      atomicWriteFileSync(join(this.root, this.nameOf(kept)), sealed, { mode: 0o600 })
    } catch (error) {
      console.warn('[groups] a bot could not be saved', { code: (error as NodeJS.ErrnoException)?.code ?? 'vault' })
      throw refusal('storage_unavailable')
    }
  }

  delete(kept: Kept): void {
    this.unlink(this.nameOf(kept))
  }

  /** Every readable bot kept for this Group across accounts. Throws when files exist but the vault is unavailable. */
  forGroup(groupId: string): Kept[] {
    const names = this.names()
    if (!names.length) return []
    const codec = this.vault()
    if (!codec) throw refusal('storage_unavailable')
    return names.flatMap((name) => {
      const kept = this.read(codec, name)
      return kept?.groupId === groupId ? [kept] : []
    })
  }

  /** Deletes every bot of a Group this profile left, of whichever account. */
  deleteGroup(groupId: string): void {
    const codec = this.vault()
    if (codec) for (const name of this.names()) if (this.read(codec, name)?.groupId === groupId) this.unlink(name)
  }

  /** The operation that made the bot names its file: it never changes, also before the bot has an ID. */
  private nameOf(kept: Kept): string {
    return `${digest(JSON.stringify([this.profile, kept.account, kept.groupId, kept.channelId, kept.memberId, kept.opId])).slice(0, 32)}.sealed`
  }

  private read(codec: SecretCodec, name: string): Kept | undefined {
    try {
      const [sum, text] = JSON.parse(codec.decrypt(fs.readFileSync(join(this.root, name))) ?? '[]') as string[]
      if (typeof text !== 'string' || digest(text) !== sum) return undefined
      const kept: unknown = JSON.parse(text)
      return validKept(kept) && kept.profile === this.profile && this.nameOf(kept) === name ? kept : undefined
    } catch {
      return undefined
    }
  }

  private names(): string[] {
    try {
      return fs.readdirSync(this.root).filter((name) => FILE.test(name))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw refusal('storage_unavailable')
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

  private unlink(name: string): void {
    try {
      fs.rmSync(join(this.root, name), { force: true, maxRetries: 3, retryDelay: 20 })
      fsyncDirectorySync(this.root)
    } catch (error) {
      console.warn('[groups] a bot kept on this computer could not be deleted', { code: (error as NodeJS.ErrnoException).code })
    }
  }
}
