import { findSentChips, sentChipName } from '../../../shared/inlineAttachments'
import { botFileHref } from './botPaths'

/** A file the owner's message carries: its name, and its path once saved (empty while it is being sent). */
export interface OwnerFile {
  name: string
  path: string
}

/**
 * The composer's stand-in token for a file's chip (`composerAttachmentChips.ts`), as a message sent before bot chats
 * sent it as a bracket still holds it: the isolate marks, the icon slot and its join, then the name.
 */
const COMPOSER_TOKEN = /⁨ ⁠ ([^⁨⁩ ]*)⁩/g

const plainName = (name: string): string => name.replace(/⁠/g, '').replace(/ /g, ' ').replace(/‑/g, '-').trim()

/** A link the bot chat's Markdown draws as the file's chip (`BotLink`), or the name alone while the file has no path. */
function chipOf(name: string, file: OwnerFile): string {
  if (!file.path) return name
  return `[${name.replace(/[[\]\\]/g, '\\$&')}](${botFileHref(file.path)})`
}

/**
 * The owner's message as its bubble's Markdown: each bracket (`[image: shot.png]`, `[file: notes.txt]`) that names one
 * of the message's files becomes that file's chip, in place, as in a thread's prompt. A bracket that names none of them
 * stays as written; an old message's composer token reads as its file's chip, or its plain name.
 */
export function ownerChipMarkdown(text: string, files: readonly OwnerFile[]): string {
  const named = (name: string) => files.find((file) => sentChipName(file.name) === sentChipName(name))
  const unwrapped = text.replace(COMPOSER_TOKEN, (_token, written: string) => {
    const name = plainName(written)
    const file = named(name)
    return file ? chipOf(name, file) : name
  })
  if (!files.length) return unwrapped
  const chips = findSentChips(unwrapped).filter((chip) => chip.kind === 'image' || chip.kind === 'file')
  if (!chips.length) return unwrapped
  let out = ''
  let from = 0
  for (const chip of chips) {
    const file = named(chip.name)
    if (!file) continue
    out += unwrapped.slice(from, chip.index) + chipOf(chip.name, file)
    from = chip.index + chip.length
  }
  return out + unwrapped.slice(from)
}
