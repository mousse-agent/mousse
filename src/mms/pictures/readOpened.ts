import type { FileHandle } from 'node:fs/promises'

/**
 * The `size` bytes of an open file, read by position (so the same handle can be read again), or undefined when it
 * holds fewer than that now.
 */
export async function readOpened(handle: FileHandle, size: number): Promise<Buffer | undefined> {
  const bytes = Buffer.alloc(size)
  let at = 0
  try {
    while (at < size) {
      const { bytesRead } = await handle.read(bytes, at, size - at, at)
      if (!bytesRead) return undefined
      at += bytesRead
    }
  } catch {
    return undefined
  }
  return bytes
}
