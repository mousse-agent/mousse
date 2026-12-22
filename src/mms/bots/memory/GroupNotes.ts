import * as fs from 'node:fs'
import { join } from 'node:path'
import { atomicWriteFileSync } from '../../data/AtomicFs'
import { ensurePrivateDirectory } from '../../data/privateAcl'
import { createSecretCodec, type SecretCodec } from '../../providers/secretCodec'
import { guardMemoryText, relativeDateRefusal } from './guard'

/** Longest text of one note, and how much one Group's notes hold together. A bot reads them all at once. */
export const MAX_GROUP_NOTE_CHARS = 400
export const MAX_GROUP_NOTES = 60

/** Whose notes: one signed-in account's bot in one Group. Set by Mousse from the turn, never by the bot. */
export interface GroupNotesPlace {
  botId: string
  account: string
  groupId: string
}
export interface GroupNote {
  id: string
  text: string
  at: string
}
type File = { v: 1; next: number; notes: GroupNote[] }

const PART = { botId: /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/, account: /^(local|[0-9a-f]{32})$/, groupId: /^[0-9a-f]{32}$/ }

const SEALED = 'notes.sealed'
/** What a first form of this wrote, not encrypted. */
const PLAIN = 'notes.json'

/**
 * What a bot keeps from a chat Group, for that Group alone. Each account, bot and Group has a folder of its own on the
 * bot's computer (`<profile>/bots/group-notes/<bot>/<account>/<group>`), apart from `bots.db`: the bot's private memory,
 * its search and its summaries have no way to it.
 *
 * - On disk they are only as the OS vault encrypted them (DPAPI, Keychain or the Linux keyring, `SecretCodec`), together
 *   with whose they are: a file copied to another place does not open there. Without a vault (`osProtected`) nothing is
 *   kept: there is no plain form.
 * - While the vault does not answer, or a file does not open, reading throws and the file stays as it is: nothing is
 *   written over it, and the notes are back once it opens. Only their owner deletes them, which needs no vault.
 * - Notes an earlier form left readable are encrypted at the start (`convert`), read back, and only then removed.
 */
export class GroupNotes {
  private readonly root: string

  constructor(
    profileHome: string,
    private readonly now: () => number = Date.now,
    private readonly codec: () => SecretCodec = createSecretCodec
  ) {
    this.root = join(profileHome, 'bots', 'group-notes')
  }

  /** Whether notes can be kept and read here now. */
  protects(): boolean {
    return this.vault() !== undefined
  }

  list(place: GroupNotesPlace): GroupNote[] {
    return this.load(place).notes
  }

  save(place: GroupNotesPlace, input: string, replaces?: string): { note: GroupNote } | { refused: string } {
    const text = input.trim().replace(/\s+/g, ' ')
    if (!text) return { refused: 'A note needs text.' }
    if (text.length > MAX_GROUP_NOTE_CHARS) return { refused: `A note holds at most ${MAX_GROUP_NOTE_CHARS} characters.` }
    const guard = guardMemoryText(text)
    if (!guard.ok) return { refused: guard.reason === 'credential' ? 'Group notes never hold a password, key or code.' : guard.message }
    const relative = relativeDateRefusal(text, this.now())
    if (relative) return { refused: relative }
    if (!this.vault()) return { refused: 'This computer can’t protect notes right now, so nothing was saved.' }
    const file = this.load(place)
    if (replaces !== undefined && !file.notes.some((note) => note.id === replaces)) return { refused: `There is no note ${replaces} here. Read the notes again.` }
    const kept = file.notes.filter((note) => note.id !== replaces)
    const same = kept.find((note) => note.text === text)
    if (same) {
      if (replaces !== undefined) this.write(place, { ...file, notes: kept })
      return { note: same }
    }
    if (kept.length >= MAX_GROUP_NOTES) return { refused: `This Group's notes are full (${MAX_GROUP_NOTES}). Replace or forget one first.` }
    const note = { id: `g${file.next}`, text, at: new Date(this.now()).toISOString() }
    this.write(place, { v: 1, next: file.next + 1, notes: [...kept, note] })
    return { note }
  }

  forget(place: GroupNotesPlace, id: string): boolean {
    const file = this.load(place)
    const notes = file.notes.filter((note) => note.id !== id)
    if (notes.length === file.notes.length) return false
    this.write(place, { ...file, notes })
    return true
  }

  /** The owner deletes every note of one Group. */
  clear(place: GroupNotesPlace): void {
    fs.rmSync(this.folder(place), { recursive: true, force: true })
  }

  /** The bot is gone from this computer for good, and its notes of every Group with it. */
  purge(botId: string): void {
    if (PART.botId.test(botId)) fs.rmSync(join(this.root, botId), { recursive: true, force: true })
  }

  /** Leaves no notes of the first form readable. Without a vault they wait, unused, for the next start or use with one. */
  convert(): void {
    const names = (folder: string, part: RegExp) => {
      try {
        return fs.readdirSync(folder).filter((name) => part.test(name))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw error
      }
    }
    let failed: unknown
    for (const botId of names(this.root, PART.botId))
      for (const account of names(join(this.root, botId), PART.account))
        for (const groupId of names(join(this.root, botId, account), PART.groupId)) {
          try {
            this.convertOne({ botId, account, groupId })
          } catch (error) {
            failed ??= error
          }
        }
    if (failed !== undefined) throw failed
  }

  private convertOne(place: GroupNotesPlace): void {
    const folder = this.folder(place)
    // Left by a write cut short: the file it was for is whole.
    fs.rmSync(join(folder, `${PLAIN}.tmp`), { force: true })
    const plain = join(folder, PLAIN)
    if (!fs.existsSync(plain)) return
    if (!fs.existsSync(join(folder, SEALED))) {
      const text = fs.readFileSync(plain, 'utf8')
      let file: File | { damaged: string }
      try {
        file = checked(JSON.parse(text))
      } catch {
        // It may hold what people said, and is no use as it is: encrypted, it stays for a repair.
        file = { damaged: text }
      }
      this.write(place, file)
    }
    // Only once what replaced it opens.
    if (this.open(place) === undefined) return
    fs.rmSync(plain, { force: true })
  }

  private folder(place: GroupNotesPlace): string {
    if (!PART.botId.test(place.botId) || !PART.account.test(place.account) || !PART.groupId.test(place.groupId)) throw new Error('Not a place for Group notes')
    return join(this.root, place.botId, place.account, place.groupId)
  }

  private load(place: GroupNotesPlace): File {
    this.convertOne(place)
    const file = this.open(place)
    return file === undefined ? { v: 1, next: 1, notes: [] } : checked(file)
  }

  /** What the sealed file holds; undefined only when there is none. */
  private open(place: GroupNotesPlace): unknown {
    let sealed: Buffer
    try {
      sealed = fs.readFileSync(join(this.folder(place), SEALED))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    const plain = this.vault()?.decrypt(sealed)
    if (plain === undefined || plain === null) throw new Error('Group notes do not open now')
    let of: unknown
    let file: unknown
    try {
      ;[of, file] = JSON.parse(plain) as unknown[]
    } catch {
      // Never the parser's own error: it quotes the text, and errors are logged.
      throw new Error('Unreadable Group notes')
    }
    if (of !== placeName(place)) throw new Error('Group notes of another place')
    return file
  }

  private write(place: GroupNotesPlace, file: File | { damaged: string }): void {
    // Encrypted before it reaches the file system, so no temporary file holds a note either.
    const sealed = this.vault()?.encrypt(JSON.stringify([placeName(place), file]))
    if (!sealed) throw new Error('No OS vault to protect Group notes')
    ensurePrivateDirectory(this.root)
    atomicWriteFileSync(join(this.folder(place), SEALED), sealed, { mode: 0o600 })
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

const placeName = ({ botId, account, groupId }: GroupNotesPlace): string => `${botId}/${account}/${groupId}`

function checked(value: unknown): File {
  const file = value as File | undefined
  if (file?.v !== 1 || !Number.isInteger(file.next) || !Array.isArray(file.notes)) throw new Error('Unreadable Group notes')
  return file
}
