import { useRef, useSyncExternalStore } from 'react'
import { BOT_FILE_MAX_WIDTH, BOT_FILE_MIN_WIDTH, botFileRef, shownFileRef } from '../../../shared/bots/personal/remoteFiles'
import { parseQualifiedId } from '../../../shared/threadRef'
import type { PictureFailure, PictureLoad } from '../../lib/pictureLoad'
import { isPictureUnsure, originalUrl, pictureState, pictureUrl, usePicture } from '../../lib/remotePictures'
import { readBotWebPicture, readRemoteFile } from '../../stores/botsStore'
import { webPictureKey } from '../../lib/webPictures'
import { remoteBotPicture, remoteBotPictureKey, remoteCopyFailure, remoteCopyFailuresVersion, retryRemoteCopy, subscribeRemoteCopyFailures } from '../../stores/remoteBotFiles'

/**
 * Pictures a bot of another computer names in its words by a full path there: one in its files folder, or one anywhere
 * that its own posted message shows, shows from that computer (`bots.remote.file`, which reads it there with
 * `bots.chat.file`, inside that folder or as the picture that message shows, and as far as this device may use the
 * bot); each is one state (`pictureLoad.ts`), with why it can't be shown when it can't.
 */

/**
 * Where a picture a bot of another computer names by its full path there is read from: its place in the files folder of
 * `botId` (a qualified id), or, for a path anywhere else that the bot's message `messageId` shows (a screenshot in a
 * worktree, say), the place that names it through that message (`shownFileRef`; the bot's computer checks the message
 * shows it). Undefined for a path elsewhere with no message of the bot's to name it.
 */
export function remoteBotPictureRef(botId: string, path: string, messageId?: string): string | undefined {
  return botFileRef(path, parseQualifiedId(botId)?.id ?? botId) ?? (messageId ? shownFileRef(messageId, path) : undefined)
}

/**
 * The picture at `ref` in the files folder of `botId`, read from its computer once it is near the chat's view, drawn as
 * wide as its box (`width`, CSS pixels) when that computer can draw it: a few pages instead of the whole file. `hash`:
 * the bytes the message that shows it names (`PictureInfo.hash`). A file written again at the same place is named with
 * other bytes by a newer message, so that message's picture is read again there instead of showing an older one's.
 */
export function useRemoteBotPicture(botId: string, ref: string, near = true, width?: number, hash?: string): PictureLoad {
  const drawn = width ? pictureRequestWidth(width) : undefined
  // A box that drew before its message was described keeps its picture when the description comes; one whose message
  // names other bytes than it was read for is read again.
  // `read`: the hash it was read under; `named`: the hash its message names now.
  const readAs = useRef({ read: hash, named: hash })
  if (hash !== readAs.current.named) {
    const was = readAs.current
    // Not one shown from a copy that may be older than asked for (`isPictureUnsure`): that one is read by the bytes named.
    const before = remoteBotPictureKey(botId, ref)
    const kept = !!hash && was.read === undefined && was.named === undefined && pictureState(before).step === 'ready' && !isPictureUnsure(before)
    // The preview finds it by the bytes its message now names (`remoteBotPictureUrl`).
    if (kept) adopted.set(remoteBotPictureKey(botId, ref, hash), before)
    readAs.current = { read: kept ? undefined : hash, named: hash }
  }
  const shown = readAs.current.read
  return usePicture(remoteBotPictureKey(botId, ref, shown), () => remoteBotPicture(botId, ref, readRemoteFile, drawn, shown), near)
}

/**
 * A picture drawn before its message was described, kept when the description came (`useRemoteBotPicture`): by the key
 * that names the bytes the description gives, the key it was read under.
 */
const adopted = new Map<string, string>()

/** How the chat's preview names such a picture: by its place there and the bytes its message names. */
export const remoteBotPictureId = (ref: string, hash?: string): string => `remote:${ref}${hash ? `#${hash}` : ''}`

/**
 * How wide a picture shown in a box `width` CSS pixels wide is asked for: in device pixels, within what the computer
 * that draws it takes (64 to 4096), so a small picture's box asks for the smallest drawing and never a refused width.
 */
export function pictureRequestWidth(width: number): number {
  return Math.min(BOT_FILE_MAX_WIDTH, Math.max(BOT_FILE_MIN_WIDTH, Math.round(width * (globalThis.devicePixelRatio || 1))))
}

/** A picture from the web a bot's message shows, as the computer that keeps it has it, for the preview. */
export function botWebOriginalUrl(botId: string, messageId: string, src: string): Promise<string | undefined> {
  return originalUrl(`${webPictureKey({ kind: 'bot', id: botId }, messageId, src)}\noriginal`, () => readBotWebPicture(botId, messageId, src))
}

/**
 * The picture at `ref` as its file is, for the preview: read once it is opened, not with the chat. `hash`: the bytes the
 * message it is opened from names, so a file written again since opens as it is now.
 */
export function remoteBotOriginalUrl(botId: string, ref: string, hash?: string): Promise<string | undefined> {
  return originalUrl(remoteBotPictureKey(botId, ref, hash), () => remoteBotPicture(botId, ref, readRemoteFile))
}

/** Its address once shown, as the message naming `hash` shows it. */
export function remoteBotPictureUrl(botId: string, ref: string, hash?: string): string | undefined {
  const key = remoteBotPictureKey(botId, ref, hash)
  const kept = adopted.get(key)
  return pictureUrl(key) ?? (kept ? pictureUrl(kept) : undefined)
}

/**
 * Why the copy here of a file a bot of another computer sent (a picture among its files, `ref` its place there) could
 * not be read, or undefined while it is read or once it is. Its box says why, with Retry (`retryRemotePicture`).
 */
export function useRemoteCopyFailure(botId: string | undefined, ref: string | undefined): PictureFailure | undefined {
  useSyncExternalStore(subscribeRemoteCopyFailures, remoteCopyFailuresVersion)
  return botId && ref ? remoteCopyFailure(botId, ref) : undefined
}

/** Retry on such a picture: its copy is read again now. */
export function retryRemotePicture(botId: string, ref: string): void {
  retryRemoteCopy(botId, ref, readRemoteFile)
}
