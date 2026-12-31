import { basename } from 'node:path'
import type { ShownPicture } from '../../shared/handedFiles'
import { PICTURE_HEAD_BYTES, pictureInfoOfBytes } from '../../shared/pictureInfo'
import { imageTypeOfBytes, REPLY_IMAGE_MAX_BYTES } from '../../shared/replyImages'
import { recordFile } from '../handedFiles/attach'

/**
 * Keeps the picture file a reply shows by its path with the thread, as a file its agent hands over is kept: the reply goes
 * on showing it when the file is changed or deleted. Its size is read once, here, and goes with the reply to every window.
 * It must be a picture by its bytes, whatever its name says, of at most `REPLY_IMAGE_MAX_BYTES`. Undefined for any other,
 * which stays a link to the file, as one that `keepShownFile` doesn't copy.
 */
export async function keepShownPicture(threadDir: string, path: string): Promise<ShownPicture | undefined> {
  const file = await recordFile(path, basename(path), threadDir, (head, size) => size <= REPLY_IMAGE_MAX_BYTES && imageTypeOfBytes(head) !== undefined, PICTURE_HEAD_BYTES)
  if (typeof file === 'string' || !file.record.kept) return undefined
  const size = pictureInfoOfBytes(file.head)
  return { ...file.record, ...(size ? { width: size.width, height: size.height } : {}) }
}
