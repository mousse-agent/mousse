import { lstatSync, readdirSync, rmSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join, sep } from 'node:path'
import type { BotFileScope } from '../../../shared/bots/personal/fileAccess'
import { SHOWN_FILES_FOLDER } from '../../../shared/handedFiles'
import { imageTypeOfBytes, localImagePath, REPLY_IMAGE_MAX_BYTES } from '../../../shared/replyImages'
import { keepShownFile } from '../../threadFiles/keepCopy'
import { shownSourcesOf } from '../../webPictures/replyWebImage'
import { openReadChecked } from '../files/BotFileAccess'

/**
 * The pictures a bot's own words and galleries show by a file's path, kept in its files folder as a thread keeps those of
 * its replies (`shown-files/<hash>/<name>`), so the chat goes on showing them when the file is deleted or drawn anew.
 * They are moved with the bot and deleted with it, and each goes once no message names it (`dropBotPictures`). A message
 * names its copy within the folder, so nothing changes when the folder is somewhere else.
 */

/**
 * Keeps the picture at `path` in the bot's files folder, and answers its copy as `<hash>/<name>`. Undefined when none is
 * kept: a file `scope` closes to the bot (a copy would hand it one it may not read), no picture by its bytes, one over
 * `REPLY_IMAGE_MAX_BYTES`, and any `keepShownFile` doesn't copy.
 */
export async function keepBotPicture(filesFolder: string, scope: BotFileScope, path: string): Promise<string | undefined> {
  const opened = await openReadChecked(scope, path)
  if (!('handle' in opened)) return undefined
  try {
    const head = Buffer.alloc(16)
    await opened.handle.read(head, 0, head.length, 0)
    if (opened.size > REPLY_IMAGE_MAX_BYTES || !imageTypeOfBytes(head)) return undefined
    await mkdir(filesFolder, { recursive: true, mode: 0o700 })
    return (await keepShownFile(filesFolder, opened.handle, path, opened.real))?.kept
  } finally {
    await opened.handle.close()
  }
}

/**
 * Removes the copies in the bot's files folder that `words`, those of its messages, don't name, and what a copying cut off
 * left. Two messages with the same picture share a copy, so it stays until neither names it. Nothing else is touched. One
 * that can't be removed now is tried again the next time.
 */
export function dropBotPictures(filesFolder: string, words: () => string): void {
  const folder = join(filesFolder, SHOWN_FILES_FOLDER)
  try {
    if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return
    const copies = readdirSync(folder, { withFileTypes: true }).filter((entry) => (entry.isDirectory() ? /^[0-9a-f]{8}$/ : /^\.[0-9a-f-]{36}\.part$/).test(entry.name))
    if (!copies.length) return
    const named = new Set([...words().matchAll(NAMED)].map(([, hash]) => hash))
    for (const { name } of copies) if (!named.has(name)) rmSync(join(folder, name), { recursive: true, force: true })
  } catch (error) {
    console.warn('copies of pictures a bot no longer shows could not be removed', { error: error instanceof Error ? error.message : String(error) })
  }
}

/** What stands before a picture's source in the words: Markdown, a reference's definition, or HTML. */
const BEFORE = String.raw`(!\[[^\]\n]*\]\(\s*<?|^ {0,3}\[[^\]\n]+\]:\s*<?|<(?:img|IMG)\s(?:[^>]*?\s)?src\s*=\s*["']?)`
/** A copy as a message's words, cards or files name it, with either slash. */
const NAMED = new RegExp(`${SHOWN_FILES_FOLDER}[\\\\/]+([0-9a-f]{8})(?![0-9a-f])`, 'g')
const KEPT = new RegExp(`${BEFORE}${SHOWN_FILES_FOLDER}/([0-9a-f]{8})/`, 'gm')

/** A path as a picture's source, with nothing in it that Markdown or HTML reads (`localImagePath` reads it back). */
const asSource = (path: string): string =>
  encodeURIComponent(path).replace(/%2F/g, '/').replace(/%3A/g, ':').replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)

/** `text` with each picture in `kept` (its file's path, and its copy) shown from its copy. Other words naming the file stay. */
export function withKeptPictures(text: string, kept: ReadonlyMap<string, string>): string {
  for (const source of new Set(shownSourcesOf(text))) {
    const copy = kept.get(localImagePath(source) ?? '')
    if (!copy) continue
    const shown = new RegExp(`${BEFORE}${source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[\\s)>"']|$)`, 'gm')
    text = text.replace(shown, (_, before: string) => `${before}${SHOWN_FILES_FOLDER}/${asSource(copy)}`)
  }
  return text
}

/** `text` as the chat shows it: each kept picture by its full path in `filesFolder`. */
export const showKeptPictures = (text: string, filesFolder: string): string =>
  !text.includes(`${SHOWN_FILES_FOLDER}/`) ? text
    : text.replace(KEPT, (_, before: string, hash: string) => `${before}${asSource(join(filesFolder, SHOWN_FILES_FOLDER, hash) + sep)}`)
