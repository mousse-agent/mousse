import { webImageAddress } from '../../shared/replyImages'
import type { FileAsset } from '../../shared/types'
import type { PictureLoad } from './pictureLoad'
import { pictureUrl, usePicture } from './remotePictures'

/**
 * Pictures from the web that a reply shows (`![…](https://…)`). The window never asks the web for one: the computer
 * that has the reply fetches and keeps it (`WebPictures` in its service) and hands the bytes over, for the reply that
 * shows it and nothing else: `bots.chat.webPicture` for a bot's chat (here, or routed to the bot's computer), and
 * `thread.replyImage` for a thread (this computer's or another's). Each picture is one state (`pictureLoad.ts`): loading,
 * shown, or failed with why.
 */

/** The chat a picture is in: a bot's or a thread's, by the id this window names it by (qualified for another computer). */
export interface WebPictureOwner { kind: 'bot' | 'thread'; id: string }

/**
 * A picture is kept by its chat, its reply and its address (one spelling of it), so a reply that shows the same
 * address twice reads it once. The key starts as the keys of that chat's other pictures do, so its computer coming back
 * online reads a failed one again (`againPicturesOf`).
 */
export const webPictureKey = (owner: WebPictureOwner, messageId: string, src: string): string =>
  `${owner.kind}\n${owner.id}\nweb\n${messageId}\n${webImageAddress(src) ?? src}`

/** The picture once shown, for the chat's preview; undefined until then. */
export function webPictureUrl(owner: WebPictureOwner, messageId: string, src: string): string | undefined {
  return pictureUrl(webPictureKey(owner, messageId, src))
}

/** The picture of `src` in the reply `messageId`, read with `read` when first shown. */
export function useWebPicture(owner: WebPictureOwner, messageId: string, src: string, read: () => Promise<FileAsset>, near = true): PictureLoad {
  return usePicture(webPictureKey(owner, messageId, src), read, near)
}

/** A web address a window may open in the person's browser when its picture can't be shown: `https:` only. */
export function webPictureLink(src: string): string | null {
  return webImageAddress(src)
}
