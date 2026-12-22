import { isAbsolute } from 'node:path'
import { showChatOnly } from '../../../shared/chatOnly'
import type { BotChatMessage } from '../../../shared/bots/personal/chat'
import { MAX_MESSAGE_PICTURES, type PictureInfo } from '../../../shared/pictureInfo'
import { isImageFile, localImagePath, markdownImages, webImageAddress } from '../../../shared/replyImages'
import type { PictureInfos } from '../../pictures/PictureInfos'
import { replyShowsFile } from '../../webPictures/replyWebImage'

/**
 * The pictures a bot chat's message shows, described for the window that draws it (`BotChatMessage.pictures`): each
 * image file it names (its attachments, and the files its words show by path) by that path, and each picture from the
 * web a bot's own words show by its address, once this computer keeps a copy of it (one never read is not fetched for
 * this). So a window gives every picture its place before the bytes come, and another computer's window can show the
 * copy it already has.
 */

/** How long a page or a live message waits for its pictures' hashes; past it, they go with their sizes alone. */
export const MESSAGE_PICTURES_WAIT_MS = 150

/**
 * How the image files a message names are described for the window that shows it. This computer's own window may be
 * told of any file the message names (`localPictureFiles`); another device only of the files it may read, through the
 * same checks as their bytes (`devicePictureFiles`).
 */
export interface PictureFiles {
  /**
   * The file at `path` described, or undefined when it is no picture or is not this window's to know of. `message`: the
   * message that names it, which may show it to another device (`shownInOwnWords`).
   */
  file(path: string, message?: ShowingMessage): Promise<PictureInfo | undefined>
  /** The file at `path` as last described, at once and without a hash; undefined when it was not. */
  known(path: string): PictureInfo | undefined
}

/** What of a message says which pictures its words show. */
export type ShowingMessage = Pick<BotChatMessage, 'id' | 'author' | 'kind' | 'text'>

/** Whether `message` is the bot's own words (a reply or a report): the only words whose pictures another device reads. */
export const isOwnWords = (message: Pick<BotChatMessage, 'author' | 'kind'>): boolean =>
  message.author === 'bot' && (message.kind === 'text' || message.kind === 'run_report')

/**
 * Whether the bot's own words in `message` show the picture file at `path`, a full path on this computer, read as the
 * chat draws them (`replyShowsFile`). Such a picture is handed to a device that uses the bot wherever it is
 * (`bots.chat.file` version 4, `shownFileRef`): the bot chose to show it. Never one the owner's words name.
 */
export function shownInOwnWords(message: ShowingMessage, path: string): boolean {
  return isOwnWords(message) && typeof message.text === 'string' && isAbsolute(path) && replyShowsFile(message.text, path)
}

/** Any file a message names, as this computer reads it: for this computer's own window. */
export const localPictureFiles = (infos: PictureInfos): PictureFiles => ({ file: (path) => infos.of(path), known: (path) => infos.peek(path) })

export interface MessagePicturesPort {
  files: PictureFiles
  /** A picture from the web this bot's chat keeps a copy of, described; undefined when there is no copy. */
  web?(address: string): Promise<PictureInfo | undefined>
  waitMs?: number
}

/** The files and web addresses `message` shows as pictures, at most `MAX_MESSAGE_PICTURES` in all. */
export function shownPictures(message: Pick<BotChatMessage, 'author' | 'kind' | 'text' | 'attachments'>): { files: string[]; web: string[] } {
  const files = new Set<string>()
  const web = new Set<string>()
  // A message from an older or partial source may lack either: it shows no picture then.
  for (const file of Array.isArray(message.attachments) ? message.attachments : []) if (typeof file?.path === 'string' && file.path && isImageFile(file.path)) files.add(file.path)
  const ownWords = isOwnWords(message)
  // Read as the chat draws it: a bot's `chat-only` block is its own words, the owner's is code.
  const text = typeof message.text !== 'string' ? '' : message.author === 'bot' ? showChatOnly(message.text) : message.text
  for (const { src } of markdownImages(text)) {
    const path = localImagePath(src)
    if (path) files.add(path)
    else if (ownWords) {
      const address = webImageAddress(src)
      if (address) web.add(address)
    }
  }
  const all = [...files].slice(0, MAX_MESSAGE_PICTURES)
  return { files: all, web: [...web].slice(0, MAX_MESSAGE_PICTURES - all.length) }
}

/**
 * `messages` with their pictures described. A message that shows none is the same object. The hashes are waited for
 * at most `waitMs` in all; a picture not described by then goes without, and is described on the next read.
 */
export async function withMessagePictures(messages: BotChatMessage[], port: MessagePicturesPort): Promise<BotChatMessage[]> {
  const wanted = messages.map(shownPictures)
  if (wanted.every((shown) => !shown.files.length && !shown.web.length)) return messages
  const described = new Map<string, PictureInfo>()
  const work = Promise.all(wanted.flatMap((shown, index) => [
    ...shown.files.map(async (path) => {
      const info = await port.files.file(path, messages[index])
      if (info) described.set(path, info)
    }),
    ...shown.web.map(async (address) => {
      const info = await port.web?.(address).catch(() => undefined)
      if (info) described.set(address, info)
    })
  ]))
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([work, new Promise<void>((done) => { timer = setTimeout(done, port.waitMs ?? MESSAGE_PICTURES_WAIT_MS) })])
  clearTimeout(timer)
  return messages.map((message, index) => {
    const shown = wanted[index]!
    const pictures: Record<string, PictureInfo> = {}
    for (const key of [...shown.files, ...shown.web]) {
      const info = described.get(key) ?? (shown.files.includes(key) ? port.files.known(key) : undefined)
      if (info) pictures[key] = info
    }
    return Object.keys(pictures).length ? { ...message, pictures } : message
  })
}

/**
 * Sends each live message once its pictures are described, in the order the messages came: a message that shows no
 * picture still waits for the one before it, so a chat never shows them out of order. Returns the function to call
 * with each message.
 */
export function describedInOrder(describe: (message: BotChatMessage, botId: string) => Promise<BotChatMessage>): <T extends { botId: string; message: BotChatMessage }>(event: T, send: (event: T) => void) => void {
  let last: Promise<unknown> = Promise.resolve()
  let pending = 0
  return (event, send) => {
    const shown = shownPictures(event.message)
    const pictures = shown.files.length > 0 || shown.web.length > 0
    // Nothing to read and nothing before it: sent at once, as before pictures were described.
    if (!pictures && !pending) return send(event)
    pending += 1
    const ready = pictures ? describe(event.message, event.botId).catch(() => event.message) : Promise.resolve(event.message)
    last = Promise.all([ready, last]).then(([message]) => {
      pending -= 1
      try {
        send(message === event.message ? event : { ...event, message })
      } catch {
        // A listener's failure never holds the messages after it.
      }
    })
  }
}
