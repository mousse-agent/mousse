import type { ChatImageAttachment } from '../../shared/types'

/** `AdapterHost.prepareImages`: fits images to the harness delivery policy before they reach the runtime. */
export type PrepareImages = (images: readonly ChatImageAttachment[]) => Promise<ChatImageAttachment[]>

/**
 * Steer images as they are sent: prepared by `prepare` when there is one and there are images, else the same array.
 * A failed preparation sends the originals, so a steer is never dropped. The input array is never changed.
 */
export async function prepareSteerImages(prepare: PrepareImages | undefined, images: readonly ChatImageAttachment[]): Promise<readonly ChatImageAttachment[]> {
  if (!prepare || !images.length) return images
  try {
    return await prepare(images)
  } catch (error) {
    console.warn('[harness] steer image preparation failed; sending the originals', error)
    return images
  }
}

/**
 * Calls `send` with the prepared steer images. With nothing to prepare, `send` runs at once (no extra tick), so a
 * runtime with no `prepare` or a steer with no images behaves exactly as before.
 */
export function sendWithPreparedImages<T>(prepare: PrepareImages | undefined, images: readonly ChatImageAttachment[], send: (images: readonly ChatImageAttachment[]) => Promise<T>): Promise<T> {
  if (!prepare || !images.length) return send(images)
  return prepareSteerImages(prepare, images).then(send)
}
