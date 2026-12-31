import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { join } from 'node:path'
import type { GroupItem, GroupItemView } from '../../../shared/groupTargets'
import { atomicWriteFileSync } from '../../data/AtomicFs'
import { ensurePrivateDirectory } from '../../data/privateAcl'
import type { SecretCodec } from '../../providers/secretCodec'
import { refusal } from '../bots/responderWire'

/** `made`: what it was made from. `last`: its latest change. Both tell a repeat of the same operation from another one. */
export type KeptItem = GroupItem & { made: string; last?: { opId: string; request: string } }
export type KeptTargets = {
  v: 1
  profile: string
  account: string
  groupId: string
  /** The owner of the bots, as a member of the Group. */
  memberId: string
  version: number
  items: KeptItem[]
  views: GroupItemView[]
  /** The approved setups that are in it. */
  setups: { opId: string; request: string }[]
}

export const digest = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

/**
 * One file for each account in a folder for each Group, written as a whole, so a change is there completely or not at all.
 * Only the OS vault opens or writes it. One that does not open is never read as "nothing there".
 */
export class TargetsStore {
  constructor(
    private readonly root: string,
    private readonly profile: string,
    private readonly codec: () => SecretCodec
  ) {}

  load(account: string, groupId: string): KeptTargets | undefined {
    let sealed: Buffer
    try {
      sealed = fs.readFileSync(this.fileOf(account, groupId))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw refusal('storage_unavailable')
    }
    const vault = this.vault()
    try {
      const kept = JSON.parse(vault.decrypt(sealed) ?? '') as KeptTargets
      if (kept.v === 1 && kept.profile === this.profile && kept.account === account && kept.groupId === groupId &&
          Number.isSafeInteger(kept.version) && Array.isArray(kept.items) && Array.isArray(kept.views) && Array.isArray(kept.setups)) return kept
    } catch {
      // Answered below.
    }
    throw refusal('storage_unavailable')
  }

  save(kept: KeptTargets): void {
    const sealed = this.vault().encrypt(JSON.stringify(kept))
    if (!sealed) throw refusal('unprotected')
    try {
      ensurePrivateDirectory(this.root)
      ensurePrivateDirectory(this.folderOf(kept.groupId))
      atomicWriteFileSync(this.fileOf(kept.account, kept.groupId), sealed, { mode: 0o600 })
    } catch {
      throw refusal('storage_unavailable')
    }
  }

  deleteGroup(groupId: string): void {
    try {
      fs.rmSync(this.folderOf(groupId), { recursive: true, force: true, maxRetries: 3, retryDelay: 20 })
    } catch (error) {
      console.warn('[groups] kept targets could not be deleted', { code: (error as NodeJS.ErrnoException).code })
    }
  }

  private folderOf(groupId: string): string {
    return join(this.root, digest(this.profile, groupId).slice(0, 32))
  }

  private fileOf(account: string, groupId: string): string {
    return join(this.folderOf(groupId), `${digest(account).slice(0, 32)}.sealed`)
  }

  private vault(): SecretCodec {
    let codec: SecretCodec | undefined
    try {
      codec = this.codec()
    } catch {
      // Answered below, as without one.
    }
    if (!codec?.osProtected?.()) throw refusal('unprotected')
    return codec
  }
}
