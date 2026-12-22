import type { BotChatMessage } from '../../../shared/bots/personal/chat'
import type { LightboxImage } from '../../chat/components/agent-elements/image-lightbox'
import { showChatOnly } from '../../../shared/chatOnly'
import { isImageFile, localImagePath, markdownImages } from '../../../shared/replyImages'

export { isImageFile, SHOWN_IMAGE_TYPES } from '../../../shared/replyImages'

/**
 * The images of a bot's chat: the owner's attached photos and screenshots, files from the bot's work and images in
 * its replies. Only raster types show (PNG, JPEG, GIF, WebP): never SVG, which can carry scripts. A file on this
 * computer is read through the Files panel's own preview path (`fs.readAsset`); a `data:` image shows as it is. A
 * picture on the web (`https:`) is never loaded by the window: the computer that has the message fetches and keeps it
 * and hands its bytes over (`webPictures.ts`); an `http:` one shows as a link.
 */

const DATA_IMAGE = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[a-z0-9+/=\s]+$/i

export type BotImageSource =
  | { kind: 'data'; url: string }
  | { kind: 'file'; path: string }
  | { kind: 'web'; url: string }
  | { kind: 'link'; url: string }
  | { kind: 'blocked' }

/** What an image's `src` in a bot chat may show as. */
export function botImageSource(src: string | undefined | null): BotImageSource {
  const value = src?.trim() ?? ''
  if (!value) return { kind: 'blocked' }
  if (/^data:/i.test(value)) return DATA_IMAGE.test(value) ? { kind: 'data', url: value } : { kind: 'blocked' }
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value)
      if (url.protocol === 'https:' && !url.username && !url.password) return { kind: 'web', url: url.toString() }
      return url.protocol === 'http:' || url.protocol === 'https:' ? { kind: 'link', url: url.toString() } : { kind: 'blocked' }
    } catch {
      return { kind: 'blocked' }
    }
  }
  const path = localImagePath(value)
  return path ? { kind: 'file', path } : { kind: 'blocked' }
}

/** The last part of a path, for a tooltip and the preview's label. */
export function fileNameOf(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path
}

type BotFile = NonNullable<BotChatMessage['attachments']>[number]

/**
 * An attached file shows as a picture when its copy (or its place on a bot's computer, or, before it is sent, its name)
 * is an image type.
 */
export const isImageAttachment = (file: BotFile): boolean => isImageFile(file.path || file.remote || file.name)

/**
 * Every image the chat shows, in display order, for the shared preview's Previous and Next: an owner's message shows
 * its attached images above its words, a bot's its words (with their images) above the files it sent. A file's
 * image is in the set once it has been read (`fileUrl`); the same image twice is in it once, where it first shows.
 * An image's id is its path, or its `data:` URL, as its tile opens it.
 */
export function botChatImages(
  messages: readonly BotChatMessage[],
  fileUrl: (path: string) => string | undefined,
  remote = false,
  /** A bot of another computer: a picture its words name there, once read from there, as its tile opens it. */
  /** `messageId`: a bot's message, which names its pictures anywhere on its computer; `pictures`: what the message says they are. */
  remoteImage?: (path: string, messageId?: string, pictures?: BotChatMessage['pictures']) => { id: string; url: string; original?: () => Promise<string | undefined> } | undefined,
  /** A picture from the web a bot's message shows, once its computer handed it over, as its tile opens it. */
  webImage?: (messageId: string, src: string) => { id: string; url: string; original?: () => Promise<string | undefined> } | undefined
): LightboxImage[] {
  const images: LightboxImage[] = []
  const fromFiles = (message: BotChatMessage) => {
    for (const file of message.attachments ?? []) {
      if (!file.path || !isImageAttachment(file)) continue
      const url = fileUrl(file.path)
      if (url) images.push({ id: file.path, url, filename: file.name })
    }
  }
  const fromText = (message: BotChatMessage) => {
    for (const { src, alt } of markdownImages(message.author === 'bot' ? showChatOnly(message.text) : message.text)) {
      const source = botImageSource(src)
      if (source.kind === 'data') images.push({ id: source.url, url: source.url, filename: alt })
      else if (source.kind === 'web') {
        const shown = message.author === 'bot' ? webImage?.(message.id, source.url) : undefined
        if (shown) images.push({ ...shown, filename: alt })
      }
      // A bot of another computer names files there, never here: they show as read from there.
      else if (source.kind === 'file' && remote) {
        const shown = remoteImage?.(source.path, message.author === 'bot' ? message.id : undefined, message.pictures)
        if (shown) images.push({ ...shown, filename: alt ?? fileNameOf(source.path) })
      } else if (source.kind === 'file') {
        const url = fileUrl(source.path)
        if (url) images.push({ id: source.path, url, filename: alt ?? fileNameOf(source.path) })
      }
    }
  }
  for (const message of messages) {
    if (message.author === 'owner') {
      fromFiles(message)
      fromText(message)
    } else {
      fromText(message)
      fromFiles(message)
    }
  }
  const seen = new Set<string>()
  return images.filter((image) => !seen.has(image.id) && Boolean(seen.add(image.id)))
}
