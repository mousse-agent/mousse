import { randomUUID } from 'node:crypto'
import { createSecretCodec, type SecretCodec } from '../../providers/secretCodec'

const SEALED = 'mousse:sealed:1:'
const UNKEPT = 'mousse:unkept:1:'
/** Most texts held in memory where there is no OS vault. */
const MAX_UNKEPT = 1_000
const MAX_KNOWN = 200

/** Words of a chat Group that are kept but can't be read now: they are waited for, never taken as nothing said. */
export class GroupWordsUnreadable extends Error {
  readonly code = 'group_words_unreadable'
  constructor() {
    super('What was said in the Group can’t be read on this computer right now.')
  }
}

/** Stands for words that are gone for good. */
export const LOST_WORDS = `${UNKEPT}gone`

export type OpenedWords = { text: string } | { unreadable: 'away' | 'gone' }

/**
 * The words of chat Groups in `bots.db` (issue #3287): on disk only as the OS vault encrypted them, for the place they
 * stand in. Without a vault they are in memory only, and a restart loses them (`gone`). There is no plain form.
 *
 * Forward only: what an earlier version wrote as plain text never comes here (`BotStore`).
 */
export class GroupWords {
  private readonly unkept = new Map<string, string>()
  /** What was sealed or opened lately, so that a turn at work does not stop when the vault goes away. */
  private readonly known = new Map<string, { place: string; text: string }>()

  constructor(private readonly codec: () => SecretCodec = createSecretCodec) {}

  /** What to store for `text` at `place` (a row and its field). */
  seal(place: string, text: string): string {
    if (!text) return text
    try {
      const vault = this.codec()
      const sealed = vault.osProtected?.() ? vault.encrypt(JSON.stringify([place, text])) : null
      if (sealed) return this.remember(SEALED + sealed.toString('base64'), place, text)
    } catch { /* kept in memory */ }
    const token = UNKEPT + randomUUID()
    this.unkept.set(token, text)
    if (this.unkept.size > MAX_UNKEPT) this.unkept.delete(this.unkept.keys().next().value!)
    return token
  }

  private remember(stored: string, place: string, text: string): string {
    this.known.set(stored, { place, text })
    if (this.known.size > MAX_KNOWN) this.known.delete(this.known.keys().next().value!)
    return stored
  }

  open(place: string, stored: string): OpenedWords {
    if (stored.startsWith(UNKEPT)) {
      const text = this.unkept.get(stored)
      return text === undefined ? { unreadable: 'gone' } : { text }
    }
    // Never shown for what it is: only what `seal` made is read here.
    if (!stored.startsWith(SEALED)) return { unreadable: 'gone' }
    const known = this.known.get(stored)
    if (known?.place === place) return { text: known.text }
    try {
      const vault = this.codec()
      const plain = vault.osProtected?.() ? vault.decrypt(Buffer.from(stored.slice(SEALED.length), 'base64')) : null
      const [at, text] = JSON.parse(plain ?? '[]') as unknown[]
      if (at === place && typeof text === 'string') return this.remember(stored, place, text), { text }
    } catch { /* away */ }
    return { unreadable: 'away' }
  }
}

/** Whether a stored value is one `seal` made: rows of earlier versions are not. */
export function isProtectedWords(stored: unknown): stored is string {
  return typeof stored === 'string' && (stored.startsWith(SEALED) || stored.startsWith(UNKEPT))
}
