import { useSyncExternalStore } from 'react'
import { BOT_FILE_MAX_WIDTH, BOT_FILE_MIN_WIDTH, botFileRef, shownFileRef } from '../../../shared/bots/personal/remoteFiles'
import { parseQualifiedId } from '../../../shared/threadRef'
import type { PictureFailure, PictureLoad } from '../../lib/pictureLoad'
import { originalUrl, pictureUrl, usePicture } from '../../lib/remotePictures'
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
 * wide as its box (`width`, CSS pixels) when that computer can draw it: a few pages instead of the whole file.
 */
export function useRemoteBotPicture(botId: string, ref: string, near = true, width?: number): PictureLoad {
  const drawn = width ? pictureRequestWidth(width) : undefined
  return usePicture(remoteBotPictureKey(botId, ref), () => remoteBotPicture(botId, ref, readRemoteFile, drawn), near)
}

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

/** The picture at `ref` as its file is, for the preview: read once it is opened, not with the chat. */
export function remoteBotOriginalUrl(botId: string, ref: string): Promise<string | undefined> {
  return originalUrl(remoteBotPictureKey(botId, ref), () => remoteBotPicture(botId, ref, readRemoteFile))
}

/** Its address once shown. */
export function remoteBotPictureUrl(botId: string, ref: string): string | undefined {
  return pictureUrl(remoteBotPictureKey(botId, ref))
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
