import type { BotChatMessage } from '../../../shared/bots/personal/chat'
import { botImageSource, fileNameOf, isImageAttachment, isImageFile } from './imageSources'
import { linkBotPaths } from './botPaths'
import { attachmentFileName } from '../../../shared/bots/personal/attachments'
import { isShownFilePath } from '../../../shared/handedFiles'
import { botFileRef, shownFileRef } from '../../../shared/bots/personal/remoteFiles'
import { parseQualifiedId } from '../../../shared/threadRef'
import { localFilePath } from '../../../shared/replyImages'
import { botFileKind, previewFiles, type BotShownFile } from './botFileKinds'

/**
 * The pictures of a bot's reply, which the chat shows as a messenger does: above the reply's words, at a good size,
 * several side by side in a carousel. They are the reply's pictures from this computer: the Markdown images in its
 * words (a picture it made is one, `![…](file:///…)`), the paths it names that are pictures, and the pictures it sent
 * as files. Pure: nothing is read here.
 */

/**
 * One picture of a reply: a file of this computer, a `data:` image, or (`remote`) a file in the files folder of a bot of
 * another computer, by its place there, or (`web`) one on the web that a gallery card of a message shows, read through
 * that message. `key` is its path, its URL, `remote:<place>` or `web:<address>`. `chip`: its path also stays in the
 * words as a chip (a path the reply names), so a picture that can't be read needs nothing more.
 */
export type ReplyImage = { key: string; name: string; chip?: true } & (
  /** `place`: a file of a bot of another computer copied here (`path`), by its place there, as its message describes it. */
  | { path: string; url?: undefined; remote?: undefined; place?: string; web?: undefined }
  | { url: string; path?: undefined; remote?: undefined; place?: undefined; web?: undefined }
  | { remote: string; path?: undefined; url?: undefined; place?: undefined; web?: undefined }
  | { web: { messageId: string; src: string }; path?: undefined; url?: undefined; remote?: undefined; place?: undefined }
)

/** A Markdown image, `![alt](src)` or `![alt](<src> "title")`. */
const MARKDOWN_IMAGE = /!\[([^\]\n]*)\]\(\s*(?:<([^>\n]+)>|([^)\s]+))(?:\s+"[^"\n]*")?\s*\)/g
/** A path the chat links as a file (botPaths.ts), in the words after linking. */
const FILE_LINK = /\]\(mousse-file:\/\/open\?path=([^)\s]+)\)/g

/**
 * The reply's pictures, in the order they come (its words first, then its files; each once), and its words without
 * the Markdown images that now show above them. A path to a picture stays in the words as its chip; a web image
 * stays in the words, where it shows inline (fetched by the bot's computer, `BotMarkdownImage`); fenced code is left as written. `remote`: the bot `botId` lives on another
 * computer, so a path in its words is a file there, never read here: a picture in its files folder there, or one
 * anywhere there that its own posted words show (`shownFileRef`), shows from that computer (`remote`, its place); one
 * elsewhere stays in the words (it can't show here); its files (their copies here) and `data:` images show too.
 */
export function replyImages(message: Pick<BotChatMessage, 'text' | 'attachments'> & Partial<Pick<BotChatMessage, 'id' | 'author' | 'kind'>>, remote = false, botId?: string): { images: ReplyImage[]; files: BotShownFile[]; text: string } {
  // The bot's own id there: its files folder is named by it.
  const ownId = remote && botId ? parseQualifiedId(botId)?.id ?? botId : undefined
  // The bot's own posted words (a reply or a report) name a picture anywhere on its computer through the message
  // (`shownFileRef`); that computer hands it over once it has checked the message shows it.
  const shownBy = remote && message.id && message.author === 'bot' && (message.kind === 'text' || message.kind === 'run_report') ? message.id : undefined
  const images: ReplyImage[] = []
  // The videos, sounds and PDFs its words show as images (`![clip](/…/clip.mp4)`): they play or show in place under
  // the words (`BotFilePreviews`), never as a broken picture.
  const files: BotShownFile[] = []
  const add = (image: ReplyImage) => {
    const known = images.find((entry) => entry.key === image.key)
    if (known) { if (image.chip) known.chip = true; return }
    images.push(image)
  }
  let fence: string | null = null
  const lines = message.text.split('\n').map((line) => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && !line.trim().slice(marker.length).trim()) fence = null
      return line
    }
    if (marker) {
      fence = marker
      return line
    }
    const kept = line.replace(MARKDOWN_IMAGE, (whole, alt: string, bracketed?: string, bare?: string) => {
      const source = botImageSource(bracketed ?? bare)
      const media = source.kind === 'blocked' ? localFilePath(bracketed ?? bare ?? '') : null
      if (media && botFileKind(media) !== 'other') {
        const name = alt.trim() || fileNameOf(media)
        if (!remote) { files.push({ name, path: media }); return '' }
        const ref = ownId ? botFileRef(media, ownId) : undefined
        if (!ref) return whole
        files.push({ name, path: '', remote: ref })
        return ''
      }
      if (source.kind === 'file' && remote) {
        const ref = ownId ? botFileRef(source.path, ownId) ?? (shownBy ? shownFileRef(shownBy, source.path) : undefined) : undefined
        if (!ref) return whole
        add({ key: `remote:${ref}`, remote: ref, name: alt.trim() || fileNameOf(source.path) })
        return ''
      }
      if (source.kind === 'file') add({ key: source.path, path: source.path, name: alt.trim() || fileNameOf(source.path) })
      else if (source.kind === 'data') add({ key: source.url, url: source.url, name: alt.trim() || 'Picture' })
      else return whole
      return ''
    })
    if (!remote) for (const [, encoded] of linkBotPaths(kept).matchAll(FILE_LINK)) {
      let path: string
      try { path = decodeURIComponent(encoded!) } catch { continue }
      if (isImageFile(path)) add({ key: path, path, name: fileNameOf(path), chip: true })
    }
    // A line that held only pictures goes with them.
    return kept.trim() || !line.trim() ? kept : null
  })
  for (const file of message.attachments ?? []) {
    // A file it sent that its words show too shows once, where its words put it.
    if (file.remote && images.some((image) => image.remote === file.remote)) continue
    if (!isImageAttachment(file)) continue
    // One whose copy here is not read yet (or could not be) keeps its box: it waits, or says why with Retry.
    if (!file.path && file.remote) add({ key: `remote-file:${file.remote}`, path: '', name: file.name, place: file.remote })
    else if (file.path) add({ key: file.path, path: file.path, name: file.name, ...(file.remote ? { place: file.remote } : {}) })
  }
  // A path its words also name as a chip shows once: from the copy kept of the picture (`shown-files`).
  const kept = new Set(images.flatMap((image) => (image.path && isShownFilePath(image.path) ? [fileNameOf(image.path)] : [])))
  const shown = images.filter((image) => !(image.chip && image.path && !isShownFilePath(image.path) && kept.has(attachmentFileName(image.path))))
  const text = lines.filter((line): line is string => line !== null).join('\n').replace(/\n{3,}/g, '\n\n').trim()
  return { images: shown, files, text }
}

/**
 * The files a message shows as previews or chips, not pictures (`previewFiles`): for a bot's message the videos,
 * sounds and PDFs its words show, then its attached files; for the owner's, its attached files.
 */
export function messageFiles(message: Pick<BotChatMessage, 'author' | 'text' | 'attachments'>, remote = false, botId?: string): BotShownFile[] {
  const fromWords = message.author === 'owner' || !message.text.includes('![') ? [] : replyImages(message, remote, botId).files
  return fromWords.length || message.attachments?.length ? previewFiles(fromWords, message.attachments) : []
}
