import { botFileRef } from '../../../shared/bots/personal/remoteFiles'
import { parseQualifiedId } from '../../../shared/threadRef'
import type { PictureLoad } from '../../lib/pictureLoad'
import { pictureUrl, usePicture } from '../../lib/remotePictures'
import { readRemoteFile } from '../../stores/botsStore'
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

/** The picture at `ref` in the files folder of `botId`, read from its computer when first shown. */
export function useRemoteBotPicture(botId: string, ref: string, near = true): PictureLoad {
  return usePicture(remoteBotPictureKey(botId, ref), () => remoteBotPicture(botId, ref, readRemoteFile), near)
}

/** Its address once shown. */
export function remoteBotPictureUrl(botId: string, ref: string): string | undefined {
  return pictureUrl(remoteBotPictureKey(botId, ref))
}
