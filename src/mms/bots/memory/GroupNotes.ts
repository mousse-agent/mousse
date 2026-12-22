import * as fs from 'node:fs'
import { join } from 'node:path'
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

/**
 * What a bot keeps from a chat Group, for that Group alone. Each account, bot and Group has a folder of its own on the
 * bot's computer (`<profile>/bots/group-notes/<bot>/<account>/<group>`), apart from `bots.db`: the bot's private memory,
 * its search and its summaries have no way to it. Only a missing file is empty: any other fault throws, and the file is kept.
 */
export class GroupNotes {
  private readonly root: string

  constructor(profileHome: string, private readonly now: () => number = Date.now) {
    this.root = join(profileHome, 'bots', 'group-notes')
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

  private folder(place: GroupNotesPlace): string {
    if (!PART.botId.test(place.botId) || !PART.account.test(place.account) || !PART.groupId.test(place.groupId)) throw new Error('Not a place for Group notes')
    return join(this.root, place.botId, place.account, place.groupId)
  }

  private load(place: GroupNotesPlace): File {
    let text: string
    try {
      text = fs.readFileSync(join(this.folder(place), 'notes.json'), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { v: 1, next: 1, notes: [] }
      throw error
    }
    const file = JSON.parse(text) as File
    if (file?.v !== 1 || !Number.isInteger(file.next) || !Array.isArray(file.notes)) throw new Error('Unreadable Group notes')
    return file
  }

  private write(place: GroupNotesPlace, file: File): void {
    const folder = this.folder(place)
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
    const path = join(folder, 'notes.json')
    fs.writeFileSync(`${path}.tmp`, JSON.stringify(file), { mode: 0o600 })
    fs.renameSync(`${path}.tmp`, path)
  }
}
