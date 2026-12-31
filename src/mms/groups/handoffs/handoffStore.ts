import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { join } from 'node:path'
import type { HandoffRoute, HandoffSeat } from '../../../shared/groupHandoffs'
import { atomicWriteFileSync, fsyncDirectorySync } from '../../data/AtomicFs'
import { ensurePrivateDirectory } from '../../data/privateAcl'
import type { SecretCodec } from '../../providers/secretCodec'
import { refusal } from '../bots/responderWire'

/** Work for one bot. `waiting`: to be posted. `sent`: its answer is awaited. `settled`: it has a result or a reason. */
export type Item = {
  id: string
  to: HandoffSeat
  text: string
  state: 'waiting' | 'sent' | 'settled'
  /** The message exactly as it is posted, kept before it is sent, so a repeat is the same one. */
  post?: string
  postedAt?: number
  /** The message in the target's channel, once its bot read it. */
  messageId?: string
  /** When something was last heard of it. */
  since?: number
  result?: string
  why?: string
}
/**
 * All that one answer of a bot gave away. `held`: the answer is not posted yet. `open`: results are awaited. `returning`:
 * they are to be posted. `returned`: the bot's own answer to them is awaited, for the work this was a part of (`parent`).
 */
export type Hand = {
  id: string
  from: HandoffSeat
  /** The question it was given away in. */
  messageId: string
  /** The bots the work went through, this one last. */
  path: string[]
  parent?: string
  state: 'held' | 'open' | 'returning' | 'returned'
  items: Item[]
  createdAt: number
  back?: { id: string; post?: string; postedAt?: number; messageId?: string; since?: number }
}
export type KeptHandoffs = { v: 1; profile: string; account: string; groupId: string; memberId: string; routes: HandoffRoute[]; hands: Hand[]
  /** The newest messages that were posted for bots, by ID (`ChannelHandoffs.isHandoff`). */
  posted: string[] }

const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const FILE = /^[0-9a-f]{32}\.sealed$/

/** What the owner allowed and what is under way, a file for each account and Group that only the OS vault opens. */
export class HandoffStore {
  constructor(private readonly root: string, private readonly profile: string, private readonly codec: () => SecretCodec) {}

  /** Undefined when there is none. Throws when there is one that can't be read now: that is not the same as none. */
  load(account: string, groupId: string): KeptHandoffs | undefined {
    const path = join(this.root, this.nameOf(account, groupId))
    if (!fs.existsSync(path)) return undefined
    const kept = this.read(path)
    if (kept?.account !== account || kept.groupId !== groupId) throw refusal('storage_unavailable')
    return kept
  }

  /** Every Group of the account. One that can't be read is passed over, and stays. */
  all(account: string): KeptHandoffs[] {
    return this.names().flatMap((name) => {
      const kept = this.read(join(this.root, name))
      return kept?.account === account ? [kept] : []
    })
  }

  save(kept: KeptHandoffs): void {
    const codec = this.vault()
    if (!codec) throw refusal('unprotected')
    try {
      const text = JSON.stringify(kept)
      const sealed = codec.encrypt(JSON.stringify([digest(text), text]))
      if (!sealed) throw new Error('not encrypted')
      ensurePrivateDirectory(this.root)
      atomicWriteFileSync(join(this.root, this.nameOf(kept.account, kept.groupId)), sealed, { mode: 0o600 })
    } catch (error) {
      console.warn('[groups] handoffs could not be saved', { code: (error as NodeJS.ErrnoException)?.code ?? 'vault' })
      throw refusal('storage_unavailable')
    }
  }

  /** This profile left the Group: whichever account's they are. */
  deleteGroup(groupId: string): void {
    for (const name of this.names()) {
      const path = join(this.root, name)
      if (this.read(path)?.groupId !== groupId) continue
      fs.rmSync(path, { force: true, maxRetries: 3, retryDelay: 20 })
      fsyncDirectorySync(this.root)
    }
  }

  empty(account: string, groupId: string, memberId: string): KeptHandoffs {
    return { v: 1, profile: this.profile, account, groupId, memberId, routes: [], hands: [], posted: [] }
  }

  private nameOf(account: string, groupId: string): string {
    return `${digest(JSON.stringify([this.profile, account, groupId])).slice(0, 32)}.sealed`
  }

  private read(path: string): KeptHandoffs | undefined {
    try {
      const [sum, text] = JSON.parse(this.vault()?.decrypt(fs.readFileSync(path)) ?? '[]') as string[]
      if (typeof text !== 'string' || digest(text) !== sum) return undefined
      const kept = JSON.parse(text) as KeptHandoffs
      return kept.v === 1 && kept.profile === this.profile && Array.isArray(kept.routes) && Array.isArray(kept.hands) && Array.isArray(kept.posted) ? kept : undefined
    } catch {
      return undefined
    }
  }

  private names(): string[] {
    try {
      return fs.readdirSync(this.root).filter((name) => FILE.test(name))
    } catch {
      return []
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
}
