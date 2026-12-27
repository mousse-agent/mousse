import { basename } from 'node:path'
import type { FileRecord } from '../../shared/handedFiles'
import { imageTypeOfBytes, REPLY_IMAGE_MAX_BYTES } from '../../shared/replyImages'
import { recordFile } from '../handedFiles/attach'

/**
 * Keeps the picture file a reply shows by its path with the thread, as a file its agent hands over is kept: the reply goes
 * on showing it when the file is changed or deleted. It must be a picture by its bytes, whatever its name says, of at most
 * `REPLY_IMAGE_MAX_BYTES`. Undefined for any other, which stays a link to the file, as one that `keepShownFile` doesn't copy.
 */
export async function keepShownPicture(threadDir: string, path: string): Promise<FileRecord | undefined> {
  const file = await recordFile(path, basename(path), threadDir, (head, size) => size <= REPLY_IMAGE_MAX_BYTES && imageTypeOfBytes(head) !== undefined)
  return typeof file !== 'string' && file.record.kept ? file.record : undefined
}
