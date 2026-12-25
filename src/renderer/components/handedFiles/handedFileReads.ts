/**
 * A handed file opened in the Files panel can find it gone since its reply's chips last asked. The panel says so here,
 * and the chips of that reply ask again what each of its files is now. So do all chips, and the tiles of the person's
 * files, once files of archived threads were removed (Settings → Storage): a thread stays open behind Settings.
 */

type Listener = (threadId?: string, messageId?: string) => void

const listeners = new Set<Listener>()

/** A read of a file the reply `messageId` handed over finished, and may have found it gone. With no reply named, any file may be. */
export function announceHandedFileRead(threadId?: string, messageId?: string): void {
  for (const listener of [...listeners]) listener(threadId, messageId)
}

/** Hears every finished read of a handed file; the returned function stops it. */
export function onHandedFileRead(listener: Listener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
