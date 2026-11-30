import { botFileRef } from '../../../shared/bots/personal/remoteFiles'
import { parseQualifiedId } from '../../../shared/threadRef'
import type { PictureLoad } from '../../lib/pictureLoad'
import { originalUrl, pictureUrl, usePicture } from '../../lib/remotePictures'
import { readBotWebPicture, readRemoteFile } from '../../stores/botsStore'
import { webPictureKey } from '../../lib/webPictures'
import { remoteBotPicture, remoteBotPictureKey } from '../../stores/remoteBotFiles'

/**
 * Pictures a bot of another computer names in its words by a full path there: one in its files folder shows from that
 * computer (`bots.remote.file`, which reads it there with `bots.chat.file`, inside that folder only and as far as this
 * device may use the bot); each is one state (`pictureLoad.ts`), with why it can't be shown when it can't.
 */

/** The picture's place in the files folder of `botId` (a qualified id), or undefined for a path anywhere else. */
export function remoteBotPictureRef(botId: string, path: string): string | undefined {
  return botFileRef(path, parseQualifiedId(botId)?.id ?? botId)
}

/**
 * The picture at `ref` in the files folder of `botId`, read from its computer once it is near the chat's view, drawn as
 * wide as its box (`width`, CSS pixels) when that computer can draw it: a few pages instead of the whole file.
 */
export function useRemoteBotPicture(botId: string, ref: string, near = true, width?: number): PictureLoad {
  const drawn = width ? Math.round(width * (globalThis.devicePixelRatio || 1)) : undefined
  return usePicture(remoteBotPictureKey(botId, ref), () => remoteBotPicture(botId, ref, readRemoteFile, drawn), near)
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
