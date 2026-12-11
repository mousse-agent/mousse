import type { BotChatMessage } from '../../../shared/bots/personal/chat'
import { isImageFile } from '../../../shared/replyImages'

/**
 * How a bot chat shows a file that is not a picture: a video plays in place, a sound in a small player, a PDF as a card
 * with its first page, anything else as a chip with its type's icon and size. Pure: nothing is read here.
 */

export type BotFileKind = 'video' | 'audio' | 'pdf' | 'other'

const VIDEO = new Set(['mp4', 'webm', 'mov', 'm4v'])
const AUDIO = new Set(['mp3', 'm4a', 'wav', 'ogg', 'opus'])

const extensionOf = (name: string) => /\.([a-z0-9]+)$/i.exec(name.trim())?.[1]?.toLowerCase() ?? ''

/** What a file shows as, by its name. HTML and SVG are never previewed in place: they are chips. */
export function botFileKind(name: string): BotFileKind {
  const extension = extensionOf(name)
  if (VIDEO.has(extension)) return 'video'
  if (AUDIO.has(extension)) return 'audio'
  if (extension === 'pdf') return 'pdf'
  return 'other'
}

/** What a shown file is, by its path (or place) when it has one: the words may name it anything ("the clip"). */
export const shownFileKind = (file: Pick<BotShownFile, 'name' | 'path' | 'remote'>): BotFileKind => botFileKind(file.path || file.remote || file.name)

/** Above this size a video's first frame or a PDF's first page is drawn only when asked (Load preview). */
export const LARGE_PREVIEW_BYTES = 200 * 1024 * 1024
/** The largest PDF whose first page is drawn at all: it is read whole (the Files panel's read limit). */
export const PDF_READ_MAX_BYTES = 100 * 1024 * 1024

/** One file a message shows: its name, its path here (empty until a copy is read), its place on a bot's computer. */
export type BotShownFile = { name: string; path: string; remote?: string }

/**
 * The file one path names, however it is written: `\` and `/` alike, no trailing separator, and on Windows paths (a
 * drive letter) without regard to case. Files of a bot of another computer are told by their place there.
 */
export function botFileKey(file: Pick<BotShownFile, 'path' | 'remote'>): string {
  if (file.remote) return `remote:${file.remote}`
  const path = file.path.replace(/\\/g, '/').replace(/\/+$/, '')
  return /^[a-z]:\//i.test(path) ? path.toLowerCase() : path
}

/**
 * The files of a message that show as previews or chips, not pictures: the ones its words show (`fromWords`, a bot's
 * `![clip](/…/clip.mp4)`) first, then its attached files, each once. A file shown in the words and also attached shows
 * once, where the words put it; the same file attached twice shows once.
 */
export function previewFiles(fromWords: readonly BotShownFile[], attachments: NonNullable<BotChatMessage['attachments']> | undefined): BotShownFile[] {
  const seen = new Map<string, BotShownFile>()
  const files: BotShownFile[] = []
  for (const file of [...fromWords, ...(attachments ?? [])]) {
    // By its path, or its place on a bot's computer, before its name: the words may name a video `chart.png`.
    if (isImageFile(file.path || file.remote || file.name)) continue
    if (!file.path && !file.remote) { files.push({ name: file.name, path: '' }); continue }
    const key = botFileKey(file)
    const known = seen.get(key)
    // A file of another computer's bot its words name has no copy here; the attached one may already have one.
    if (known) { if (!known.path && file.path) known.path = file.path; continue }
    const shown = { name: file.name, path: file.path, ...(file.remote ? { remote: file.remote } : {}) }
    seen.set(key, shown)
    files.push(shown)
  }
  return files
}

/** The first message showing a previewed file: its id and when it was sent. */
export type FirstPreview = { id: string; at: string }

/**
 * Where each previewed file (a video, a sound, a PDF) first shows among the chat's loaded messages, in order: by its
 * key (`botFileKey`), the first message showing it. A later message showing the same file links to that one ("Same
 * file as above") instead of drawing a second big preview, unless the file changed after that message was sent
 * (`changedSince`). A chip (any other file) always shows.
 */
export function firstPreviews(messages: ReadonlyArray<{ id: string; at: string; files: readonly BotShownFile[] }>): ReadonlyMap<string, FirstPreview> {
  const first = new Map<string, FirstPreview>()
  for (const message of messages) {
    for (const file of message.files) {
      if ((!file.path && !file.remote) || shownFileKind(file) === 'other') continue
      const key = botFileKey(file)
      if (!first.has(key)) first.set(key, { id: message.id, at: message.at })
    }
  }
  return first
}

/**
 * Whether the file at a path was written after the first message showing it was sent (`first.at`): it is then not the
 * file that message showed, and a later message shows it in full rather than as "Same file as above". A message keeps
 * only the path, so its write time is the one sign of a file written over in place.
 */
export function changedSince(first: FirstPreview, mtimeMs: number): boolean {
  const sent = Date.parse(first.at)
  return Number.isFinite(sent) && mtimeMs > sent
}
