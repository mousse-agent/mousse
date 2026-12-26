/** Maximum bytes buffered whole in memory for non-streamed previews (images, PDFs, full reads). */
export const MAX_ASSET_BYTES = 100 * 1024 * 1024

/** Maximum bytes for video previews streamed in bounded byte ranges (never buffered whole in memory). */
export const MAX_VIDEO_ASSET_BYTES = 4 * 1024 * 1024 * 1024

/**
 * The largest text file a window opens. On its way it grows to at most three times its size (bytes that are not UTF-8),
 * so it still fits the 32 MiB a reply may be, from the service and from another computer.
 */
export const FILE_TEXT_MAX_BYTES = 10 * 1024 * 1024

/** The largest text file a caller of `files.read` gets that does not ask for more (`maxBytes`): a phone draws every line. */
export const FILE_TEXT_DEFAULT_BYTES = 512 * 1024

/**
 * Bytes of a file preview in one `files.readAsset` reply. A preview can be 100 MB, a daemon message
 * is limited, and the bytes travel as base64 (a third larger), so a caller joins pieces of this size.
 */
export const FILE_ASSET_PIECE_BYTES = 8 * 1024 * 1024

/**
 * Bytes of a save one `files.save` request can carry. A request to the daemon is one frame of at
 * most 4 MiB, and the text travels JSON-escaped, so this is the 4 MiB less room for the rest of the request.
 */
export const FILES_SAVE_MAX_BYTES = 4 * 1024 * 1024 - 64 * 1024

/** Whether a save is too large for one `files.save` request, counting the bytes it takes on the wire. */
export function saveExceedsRequest(content: string): boolean {
  // Cheap bound first: JSON never shrinks a string below its UTF-16 length, and an escape-free
  // ASCII string is exactly that long.
  if (content.length > FILES_SAVE_MAX_BYTES) return true
  return new TextEncoder().encode(JSON.stringify(content)).length > FILES_SAVE_MAX_BYTES
}

export const SAVE_TOO_LARGE_MESSAGE = 'This file is too large to save from the editor (the limit is about 4 MB). Nothing was written.'
