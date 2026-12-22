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
/** `damaged`: text of a first-form file that could not be read as notes, kept for a repair and used for nothing. */
type File = { v: 1; next: number; notes: GroupNote[]; damaged?: string[] }
type Sealed = File | { damaged: string[] }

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
 * - Notes an earlier form left readable are encrypted at the start (`convert`), read back, and only then removed. Where
 *   there are encrypted ones already, those stay and the ones they lack are added.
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
    this.write(place, { ...file, next: file.next + 1, notes: [...kept, note] })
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
    let failed: unknown
    // A folder or place that fails keeps no other from its turn.
    const names = (folder: string, part: RegExp) => {
      try {
        return fs.readdirSync(folder).filter((name) => part.test(name))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failed ??= error
        return []
      }
    }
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
    const held = this.open(place)
    const both = joined(held, fs.readFileSync(plain, 'utf8'))
    if (JSON.stringify(held) !== JSON.stringify(both)) this.write(place, both)
    // Only once all of it reads back from what replaced it.
    if (JSON.stringify(this.open(place)) !== JSON.stringify(both)) throw new Error('Group notes did not read back')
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
    const parts = parsed(plain)
    // A part missing is damage, never "no notes": the next save would write over it.
    if (!Array.isArray(parts) || parts.length !== 2 || parts[1] === null) throw new Error('Unreadable Group notes')
    if (parts[0] !== placeName(place)) throw new Error('Group notes of another place')
    return parts[1]
  }

  private write(place: GroupNotesPlace, file: Sealed): void {
    // Encrypted before it reaches the file system, so no temporary file holds a note either.
    const plain = JSON.stringify([placeName(place), file])
    const vault = this.vault()
    const sealed = vault?.encrypt(plain)
    if (!vault || !sealed) throw new Error('No OS vault to protect Group notes')
    // Opened before it replaces the notes there: after that, what a failing vault made of them would be all that is left.
    if (vault.decrypt(sealed) !== plain) throw new Error('Group notes did not read back')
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

/** Undefined when it is not JSON. Never the parser's own error: it quotes the text, and errors are logged. */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function isFile(value: unknown): value is File {
  const file = value as File | null | undefined
  if (file?.v !== 1 || !Array.isArray(file.notes)) return false
  // A number that can be counted on from, by a whole file of notes.
  if (!Number.isSafeInteger(file.next) || file.next < 1 || !Number.isSafeInteger(file.next + MAX_GROUP_NOTES)) return false
  // Each note has a number of its own below the next one, or a new note could take it and be forgotten with it.
  const free = (id: unknown) => typeof id === 'string' && /^g[1-9]\d*$/.test(id) && Number(id.slice(1)) < file.next
  return file.notes.every((note) => free(note?.id) && typeof note.text === 'string' && typeof note.at === 'string') && new Set(file.notes.map((note) => note.id)).size === file.notes.length
}

function checked(value: unknown): File {
  if (!isFile(value)) throw new Error('Unreadable Group notes')
  return value
}

/** The encrypted notes with those of a readable file added: nothing of either is lost, whichever is damaged. */
function joined(held: unknown, text: string): Sealed {
  const found = parsed(text)
  const damaged = new Set((held as Sealed | undefined)?.damaged ?? [])
  if (held !== undefined && !isFile(held) && !damaged.size) damaged.add(JSON.stringify(held))
  if (!isFile(found)) damaged.add(text)
  const rest = damaged.size ? { damaged: [...damaged] } : {}
  if (!isFile(held)) return isFile(found) ? { ...found, ...rest } : { damaged: [...damaged] }
  if (!isFile(found)) return { ...held, ...rest }
  let next = Math.max(held.next, found.next)
  const notes = [...held.notes]
  for (const note of found.notes) {
    if (notes.some((one) => one.text === note.text)) continue
    notes.push(notes.some((one) => one.id === note.id) ? { ...note, id: `g${next++}` } : note)
  }
  return { ...held, next, notes, ...rest }
}
