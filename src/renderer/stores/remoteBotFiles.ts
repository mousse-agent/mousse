import type { BotChatMessage } from '../../shared/bots/personal/chat'
import type { BotChatAttachment } from '../../shared/bots/personal/methods'
import { isBotFileRef } from '../../shared/bots/personal/remoteFiles'
import { asPictureInfo } from '../../shared/pictureInfo'
import { webImageAddress } from '../../shared/replyImages'
import type { FileAsset } from '../../shared/types'
import { isQualifiedId } from '../../shared/threadRef'
import { fileLocation } from '../utils/filesBrowse'
import { adoptFilePreview, recheckFileImage } from '../components/bots/fileImageCache'
import { isImageFile } from '../components/bots/imageSources'
import { pictureFailure, type PictureFailure } from '../lib/pictureLoad'
import { pictureUnsure } from '../lib/remotePictures'

/**
 * The files of a bot of another computer, as its chat in this window shows them. Its messages name each file by its
 * place in the bot's files folder there (a relative path); here that place is the file's `remote`, and its `path` is
 * the file's copy on this computer once read (`bots.remote.file`), empty until then, so no path of the other computer
 * ever reaches a read here. Pictures are read as their messages come; other files only when they are sent again
 * (Retry). A chat not opened reads nothing.
 */

/**
 * Reads the copy of a bot's file on this computer (`bots.remote.file`). `hash`: the content hash its message gives, so a
 * copy here with those bytes is answered without asking the bot's computer. `messageId`: the message the file is opened
 * from; a copy read for another message is read again unless the bot's computer says its bytes are the same.
 */
export type RemoteFileRead = (botId: string, ref: string, hash?: string, width?: number, messageId?: string) => Promise<{ path: string; kept?: true }>

/** Each file's copy here, once read, by `botId` and place. */
const copies = new Map<string, string>()
const loading = new Map<string, Promise<string>>()
/** Pictures whose read failed: not read again on their own until the chat is opened again (`forgetFailedRemoteFiles`). */
const failed = new Set<string>()
/** The composer's pictures of files just sent, shown until their copy is read. */
const previews = new Map<string, string>()
/** Each picture's content hash as the newest message that shows it gives (`BotChatMessage.pictures`), and that message's `seq`. */
const hashes = new Map<string, string>()
const hashSeqs = new Map<string, number>()
const listeners = new Set<(botId: string) => void>()
let generation = 0
/** Bumped for a bot whose copies were forgotten (`forgetRemoteBot`): a read under way for it keeps nothing. */
const forgotten = new Map<string, number>()

const keyOf = (botId: string, ref: string) => `${botId}\n${ref}`

let listedRemote: (botId: string) => boolean = () => false
/** How a listed bot says it lives on another computer (its row's `lives`); the bots store sets it. */
export function setRemoteBotLookup(lookup: (botId: string) => boolean): void {
  listedRemote = lookup
}
/** A bot of another computer: its row says where it lives, or its id is qualified (`<node>:<botId>`). */
export const isRemoteBot = (botId: string): boolean => listedRemote(botId) || isQualifiedId(botId)

type ShownFile = { path: string; remote?: string; previewUrl?: string }

function place<T extends ShownFile>(botId: string, file: T): T {
  const ref = typeof file.remote === 'string' ? file.remote : file.path
  if (!isBotFileRef(ref)) {
    // Not a file of the bot's folder: nothing to show it from, and never a path of that computer read as one of this one.
    if (file.path === '' && file.remote === undefined && file.previewUrl === undefined) return file
    const { remote: _remote, previewUrl: _preview, ...rest } = file
    return { ...rest, path: '' } as T
  }
  const key = keyOf(botId, ref)
  const path = copies.get(key) ?? ''
  const preview = path ? undefined : previews.get(key)
  if (file.path === path && file.remote === ref && file.previewUrl === preview) return file
  const { previewUrl: _preview, ...rest } = file
  return { ...rest, path, remote: ref, ...(preview ? { previewUrl: preview } : {}) } as T
}

/**
 * `messages` of `botId` with their files placed: a bot of another computer's each with its place there (`remote`) and
 * its copy here (`path`, empty until read). A message nothing changed in is the same object; any other bot's are as
 * they are.
 */
export function placeRemoteFiles(botId: string, messages: BotChatMessage[]): BotChatMessage[] {
  if (!isRemoteBot(botId)) return messages
  notePictureHashes(botId, messages)
  let changed = false
  const placed = messages.map((message) => {
    const attachments = message.attachments?.map((file) => place(botId, file))
    const cards = message.cards?.map((card) => {
      if (card.type !== 'gallery') return card
      const files = card.files.map((file) => place(botId, file))
      return files.every((file, index) => file === card.files[index]) ? card : { ...card, files }
    })
    const same = (!attachments || attachments.every((file, index) => file === message.attachments![index])) &&
      (!cards || cards.every((card, index) => card === message.cards![index]))
    if (same) return message
    changed = true
    return { ...message, ...(attachments ? { attachments } : {}), ...(cards ? { cards } : {}) }
  })
  return changed ? placed : messages
}

/**
 * Keeps the content hash each message gives its pictures in the bot's files folder, for reading their copies: the
 * newest message's, whichever page of the chat comes last.
 */
function notePictureHashes(botId: string, messages: readonly BotChatMessage[]): void {
  const note = (key: string, hash: string, seq: number) => {
    if ((hashSeqs.get(key) ?? -Infinity) > seq) return
    // Other bytes there now: a read of the earlier ones that failed does not stop this one's.
    if (hashes.has(key) && hashes.get(key) !== hash && failed.delete(key)) {
      failures.delete(key)
      failuresChanged()
    }
    hashes.set(key, hash)
    hashSeqs.set(key, seq)
  }
  for (const message of messages) {
    for (const [ref, value] of Object.entries(message.pictures ?? {})) {
      const hash = asPictureInfo(value)?.hash
      if (!hash) continue
      if (isBotFileRef(ref)) note(keyOf(botId, ref), hash, message.seq)
      // A picture from the web, by its address: its copy here is found by this hash (`bots.remote.webPicture`).
      else if (webImageAddress(ref) === ref) note(keyOf(botId, webKey(ref)), hash, message.seq)
    }
  }
}

const webKey = (address: string) => `web\n${address}`

/**
 * The content hash the newest message of `botId` gives the picture from the web at `src`, or undefined (a message from
 * an older computer, or one whose computer had not kept that picture yet when it was listed).
 */
export function remoteWebPictureHash(botId: string, src: string): string | undefined {
  const address = webImageAddress(src)
  return address ? hashes.get(keyOf(botId, webKey(address))) : undefined
}

/** Reads a copy kept on this computer, as the Files panel reads a file. */
export function readRemoteCopy(path: string): Promise<FileAsset> {
  const at = fileLocation(path)
  return window.mousse.fs.readAsset(at.path, undefined, null, at.root)
}

/** The copy here of a file of `botId` at `ref` this window already read, if any. */
export const knownRemoteCopy = (botId: string, ref: string): string | undefined => copies.get(keyOf(botId, ref))

/** Calls `listener` with the bot whose file was just copied here; its chat is placed again. Returns the stop. */
export function onRemoteFileCopied(listener: (botId: string) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Whether the newest message that shows the file at `key` names other bytes than its copy here was read for. */
function copyOutdated(key: string): boolean {
  const hash = hashes.get(key)
  return hash !== undefined && copiedAs.get(key) !== hash
}

/** Each read of a copy in the order asked, and the newest that has answered, by file: an older answer keeps nothing. */
let readSeq = 0
const answered = new Map<string, number>()

/**
 * The copy of one file of `botId` here, read once at a time. `again`: asked for even when a copy is known, since the
 * computer keeps its copies within limits and may have let this one go (it is read again then); the known copy shows
 * meanwhile. `messageId`: the message the file is opened from, for this computer to check the copy against; only a read
 * under way for the same message is joined. The copy and the message it was read for (`readFor`) change together: a
 * read for no message leaves the copy read for none. A read that answers after one asked later has answered keeps
 * nothing.
 */
function copyOf(botId: string, ref: string, read: RemoteFileRead, again = false, messageId?: string): Promise<string> {
  const key = keyOf(botId, ref)
  const known = copies.get(key)
  // The bytes the newest message that shows it names: a copy read for other bytes is of the file before it was written
  // again at the same place, and is read again.
  const hash = hashes.get(key)
  if (known && !again && !copyOutdated(key)) return Promise.resolve(known)
  const pending = loading.get(key)
  if (pending && (messageId === undefined || loadingFor.get(key) === messageId) && (hash === undefined || loadingAs.get(key) === hash)) return pending
  const owner = generation
  const ownerBot = forgotten.get(botId) ?? 0
  const seq = ++readSeq
  const asked = messageId === undefined ? read(botId, ref, hash) : read(botId, ref, hash, undefined, messageId)
  const work = asked.then((copy) => {
    if (owner !== generation || ownerBot !== (forgotten.get(botId) ?? 0)) return copy.path
    // A read asked for later has answered already: its copy is the one kept.
    if ((answered.get(key) ?? 0) > seq) return copy.path
    answered.set(key, seq)
    const was = copies.get(key)
    copies.set(key, copy.path)
    // A copy answered while that computer could not be asked may be older than the bytes asked for: the next look asks
    // again, once that computer can say.
    if (hash === undefined || copy.kept) copiedAs.delete(key)
    else copiedAs.set(key, hash)
    // Read again at the same path here: a picture already shown from it is checked again (the bytes may be others).
    if (was === copy.path && !copy.kept) recheckFileImage(copy.path)
    if (messageId === undefined) readFor.delete(key)
    else readFor.set(key, messageId)
    failed.delete(key)
    const preview = previews.get(key)
    if (preview) {
      previews.delete(key)
      adoptFilePreview(copy.path, preview)
    }
    if (was !== copy.path || preview) for (const listener of listeners) listener(botId)
    return copy.path
  }).finally(() => {
    if (loading.get(key) !== work) return
    loading.delete(key)
    loadingFor.delete(key)
    loadingAs.delete(key)
  })
  loading.set(key, work)
  if (hash === undefined) loadingAs.delete(key)
  else loadingAs.set(key, hash)
  if (messageId === undefined) loadingFor.delete(key)
  else loadingFor.set(key, messageId)
  return work
}

/**
 * The key of a picture a bot of another computer names in its words, by its place there and the bytes its message names
 * there (`hash`, when it names them), so a file written again at the same place is read again (`remotePictures.ts`).
 */
export const remoteBotPictureKey = (botId: string, ref: string, hash?: string): string => `bot\n${keyOf(botId, ref)}${hash ? `\n${hash}` : ''}`

/** The start of the keys of every such picture of `botId`. */
export const remoteBotPicturesOf = (botId: string): string => `bot\n${botId}\n`

/**
 * The bytes of a picture a bot of another computer names in its words: its copy here (read from the bot's files
 * folder there the first time, as its sent files are), read as the Files panel reads a file.
 */
export async function remoteBotPicture(botId: string, ref: string, read: RemoteFileRead, width?: number, hash?: string): Promise<FileAsset> {
  const readCopy = readRemoteCopy
  // Drawn as wide as its box by the bot's computer when it can (or the file itself when it can't), kept apart from the
  // file's own copy, which Save, Show in folder and the preview read. `hash`: the bytes the message that shows it names.
  if (width) {
    const drawn = async () => {
      const copy = await read(botId, ref, hash ?? hashes.get(keyOf(botId, ref)), width)
      // Kept here while that computer could not be asked: shown, and read again once its chat is read again.
      if (copy.kept) pictureUnsure(remoteBotPictureKey(botId, ref, hash))
      return copy
    }
    // This computer keeps its copies within limits and may have let this one go: asked for again, it is read again.
    return readCopy((await drawn()).path).catch(async () => readCopy((await drawn()).path))
  }
  // An older message's bytes (the preview opened from it): read as it names them, leaving the copy the newest message's
  // files show to its own reads.
  if (hash !== undefined && hash !== hashes.get(keyOf(botId, ref))) {
    const own = async () => readCopy((await read(botId, ref, hash)).path)
    return own().catch(own)
  }
  const known = copies.has(keyOf(botId, ref))
  const path = await copyOf(botId, ref, read)
  if (!known) return readCopy(path)
  // This computer keeps its copies within limits and may have let this one go: it is read from there again.
  return readCopy(path).catch(async () => readCopy(await copyOf(botId, ref, read, true)))
}

/**
 * Why each picture in `failed` could not be read, for its box to say so (`remoteCopyFailure`). An entry counts only while
 * its key is in `failed`: a copy read since, or a bot or profile forgotten, clears that set, and the reason goes with it.
 */
const failures = new Map<string, PictureFailure>()
const failureListeners = new Set<() => void>()
let failureVersion = 0
function failuresChanged(): void {
  failureVersion += 1
  for (const listener of failureListeners) listener()
}

/** Calls `listener` when a picture's read fails, or a failed one is tried again. Returns the stop. */
export function subscribeRemoteCopyFailures(listener: () => void): () => void {
  failureListeners.add(listener)
  return () => { failureListeners.delete(listener) }
}

/** A number that moves with each such change (`useSyncExternalStore`). */
export const remoteCopyFailuresVersion = (): number => failureVersion

/** Why the copy here of the picture at `ref` of `botId` could not be read; undefined while it is read or once it is. */
export function remoteCopyFailure(botId: string, ref: string): PictureFailure | undefined {
  const key = keyOf(botId, ref)
  return failed.has(key) ? failures.get(key) ?? 'unreadable' : undefined
}

/** Reads one picture's copy, keeping why it failed when it does. */
function copyPicture(botId: string, ref: string, read: RemoteFileRead): void {
  const key = keyOf(botId, ref)
  void copyOf(botId, ref, read).catch((error: unknown) => {
    failed.add(key)
    failures.set(key, pictureFailure(error))
    failuresChanged()
  })
}

/** Reads the pictures of `messages` (placed) that have no copy here yet. */
export function copyRemotePictures(botId: string, messages: readonly BotChatMessage[], read: RemoteFileRead): void {
  if (!isRemoteBot(botId)) return
  // The newest first: a chat opens at its end, and reads wait their turn.
  for (const message of [...messages].reverse()) {
    const files = [...(message.attachments ?? []), ...(message.cards ?? []).flatMap((card) => (card.type === 'gallery' ? card.files : []))]
    for (const file of files) {
      const ref = file.remote
      if (!ref || !isImageFile(file.name || ref)) continue
      // A copy here is read again only when a message names other bytes for its place (the file was written again).
      if (file.path && !copyOutdated(keyOf(botId, ref))) continue
      if (failed.has(keyOf(botId, ref))) continue
      copyPicture(botId, ref, read)
    }
  }
}

/** Retry on a picture whose copy could not be read: it is read again now, and its box waits meanwhile. */
export function retryRemoteCopy(botId: string, ref: string, read: RemoteFileRead): void {
  const key = keyOf(botId, ref)
  failed.delete(key)
  failures.delete(key)
  failuresChanged()
  copyPicture(botId, ref, read)
}

/** The pictures of `botId` that could not be read are tried again on their next look (its chat opened again). */
export function forgetFailedRemoteFiles(botId: string): void {
  let changed = false
  for (const key of failed) {
    if (!key.startsWith(`${botId}\n`)) continue
    failed.delete(key)
    failures.delete(key)
    changed = true
  }
  if (changed) failuresChanged()
}

/**
 * The copies of `botId`'s files this window knows, asked for again as its chat is read again: each is then the most
 * recently shown on this computer, and one let go since is read again, so Save, Show in folder and Retry find it.
 */
export function recheckRemoteCopies(botId: string, read: RemoteFileRead): void {
  const prefix = `${botId}\n`
  for (const key of [...copies.keys()]) {
    if (!key.startsWith(prefix)) continue
    void copyOf(botId, key.slice(prefix.length), read, true).catch(() => undefined)
  }
}

/**
 * The composer's picture of a file just sent to `botId`, shown at its place there until its copy here is read. Takes
 * the URL over.
 */
export function holdRemotePreview(botId: string, ref: string, url: string): void {
  const key = keyOf(botId, ref)
  const copy = copies.get(key)
  if (copy) adoptFilePreview(copy, url)
  else {
    const was = previews.get(key)
    if (was && was !== url) URL.revokeObjectURL(was)
    previews.set(key, url)
  }
}

/** The files to send again (Retry), each as its copy here; a file of another computer's bot is read for it first. */
export async function filesToSend(botId: string, files: ReadonlyArray<{ name: string; path: string; remote?: string }>, read: RemoteFileRead): Promise<BotChatAttachment[]> {
  // Asked for again: the copy known here may have been let go since.
  return Promise.all(files.map(async (file) => ({ name: file.name, path: file.remote ? await copyOf(botId, file.remote, read, true) : file.path })))
}

/** Forgets what this window kept for a bot of another computer that left its list: its copies, pictures and failures. */
export function forgetRemoteBot(botId: string): void {
  forgotten.set(botId, (forgotten.get(botId) ?? 0) + 1)
  const mine = (key: string) => key.startsWith(`${botId}\n`)
  for (const key of [...copies.keys()]) if (mine(key)) copies.delete(key)
  for (const key of [...answered.keys()]) if (mine(key)) answered.delete(key)
  for (const key of [...loading.keys()]) if (mine(key)) loading.delete(key)
  for (const key of [...loadingFor.keys()]) if (mine(key)) loadingFor.delete(key)
  for (const key of [...failed]) if (mine(key)) failed.delete(key)
  for (const key of [...hashes.keys()]) if (mine(key)) hashes.delete(key)
  for (const key of [...hashSeqs.keys()]) if (mine(key)) hashSeqs.delete(key)
  for (const key of [...readFor.keys()]) if (mine(key)) readFor.delete(key)
  for (const key of [...copiedAs.keys()]) if (mine(key)) copiedAs.delete(key)
  for (const key of [...loadingAs.keys()]) if (mine(key)) loadingAs.delete(key)
  for (const [key, url] of [...previews]) {
    if (!mine(key)) continue
    URL.revokeObjectURL(url)
    previews.delete(key)
  }
  for (const key of [...failures.keys()]) if (mine(key)) failures.delete(key)
}

/** How many copies, reads, failures and pictures this window keeps for `botId` (tests). */
export function remoteFilesKeptFor(botId: string): number {
  const mine = (key: string) => key.startsWith(`${botId}\n`)
  return [...copies.keys(), ...loading.keys(), ...failed, ...previews.keys()].filter(mine).length
}

/** Forgets every copy and picture (a profile switch); tests start clean. */
export function resetRemoteBotFiles(): void {
  generation += 1
  for (const url of previews.values()) URL.revokeObjectURL(url)
  copies.clear()
  answered.clear()
  loading.clear()
  loadingFor.clear()
  failed.clear()
  previews.clear()
  hashes.clear()
  hashSeqs.clear()
  readFor.clear()
  copiedAs.clear()
  loadingAs.clear()
  failures.clear()
}


/** Which message each file's copy here was read for (`remoteFileToOpen`), by `botId` and place. */
const readFor = new Map<string, string>()
/** Which message each read under way is for (`copyOf`), by `botId` and place; absent for a read for none. */
const loadingFor = new Map<string, string>()
/** The bytes (content hash) each copy here, and each read under way, was asked for, by `botId` and place. */
const copiedAs = new Map<string, string>()
const loadingAs = new Map<string, string>()

/**
 * The copy on this computer of a file in the files folder of `botId` there (any file, not only a picture), to open from
 * the message `messageId`: what a click on one of its file pills opens. A copy read for another message is read again,
 * since the bot may have handed a changed file at the same place since; and one that `exists` can't find (this computer
 * let it go) is read again once.
 */
export async function remoteFileToOpen(botId: string, ref: string, read: RemoteFileRead, messageId: string | undefined, exists: (path: string) => Promise<unknown>): Promise<string> {
  const key = keyOf(botId, ref)
  const stale = messageId === undefined || readFor.get(key) !== messageId
  let copy = await copyOf(botId, ref, read, stale, messageId)
  try {
    await exists(copy)
  } catch {
    copy = await copyOf(botId, ref, read, true, messageId)
  }
  return copy
}
