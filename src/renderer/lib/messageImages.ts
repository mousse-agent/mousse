import type { ChatMessage, QueuedMessage } from '../../shared/types'
import { useAppStore } from '../stores/appStore'
import { isOptimisticQueueItem } from './queuedContent'

/** Where an image is that a transcript sent without its bytes. */
export interface MissingImage {
  messageId: string
  index: number
}

const hasBytes = (image: { data?: unknown }): boolean => typeof image.data === 'string' && image.data.length > 0

/**
 * The images of `messages` that came without their bytes (a long thread of another computer sends its
 * older images by name and type only), newest first, at most `limit`.
 */
export function missingImages(messages: readonly Pick<ChatMessage, 'id' | 'images'>[], limit = 24): MissingImage[] {
  const found: MissingImage[] = []
  for (let at = messages.length - 1; at >= 0 && found.length < limit; at -= 1) {
    const message = messages[at]
    message.images?.forEach((image, index) => {
      if (!hasBytes(image) && found.length < limit) found.push({ messageId: message.id, index })
    })
  }
  return found
}

type ImageBytes = { name: string; mimeType: string; data: string }

export interface MessageImageDeps {
  fetchImage: (threadId: string, messageId: string, index: number) => Promise<ImageBytes>
  /** The shown thread's messages, and a way to replace one of them. */
  shown: () => { threadId: string | null; messages: readonly ChatMessage[] }
  update: (message: ChatMessage) => void
}

const requested = new Set<string>()
const CONCURRENCY = 3
/** An image that could not be fetched is asked for again after these waits (the other computer was busy or reconnecting). */
const RETRY_DELAYS_MS = [1000, 3000, 9000]
const retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
const keyOf = (threadId: string, image: MissingImage) => `${threadId}:${image.messageId}:${image.index}`

/** One image to fetch: its key in `requested`, and the fetch, true when done (fetched, or no longer wanted). */
interface ImageFetch {
  key: string
  run: () => Promise<boolean>
}

const defaultDeps: MessageImageDeps = {
  fetchImage: (threadId, messageId, index) => window.mousse.threads.messageImage(threadId, messageId, index),
  shown: () => {
    const state = useAppStore.getState()
    return { threadId: state.activeThreadId, messages: state.messages }
  },
  update: (message) => useAppStore.getState().updateMessage(message)
}

/** Fetches one image into its message; false when it could not be fetched. */
async function fetchInto(threadId: string, image: MissingImage, deps: MessageImageDeps): Promise<boolean> {
  try {
    const bytes = await deps.fetchImage(threadId, image.messageId, image.index)
    const shown = deps.shown()
    if (shown.threadId !== threadId) {
      // The person moved on before it came: it is asked for again when this thread is opened.
      requested.delete(keyOf(threadId, image))
      return true
    }
    const message = shown.messages.find((entry) => entry.id === image.messageId)
    if (!message?.images?.[image.index]) return true
    const images = message.images.map((entry, index) => (index === image.index ? { ...entry, data: bytes.data } : entry))
    deps.update({ ...message, images })
    return true
  } catch {
    return false
  }
}

/** Asks again for an image that could not be fetched, a few times with growing waits, while its thread is shown. */
function retryLater(job: ImageFetch, stillShown: () => boolean, attempt = 0): void {
  if (attempt >= RETRY_DELAYS_MS.length || retryTimers.has(job.key)) return
  retryTimers.set(job.key, setTimeout(() => {
    retryTimers.delete(job.key)
    // Forgotten (Retry, or the thread opened again) means a newer request owns it.
    if (!requested.has(job.key)) return
    if (!stillShown()) {
      requested.delete(job.key)
      return
    }
    void job.run().then((fetched) => { if (!fetched) retryLater(job, stillShown, attempt + 1) })
  }, RETRY_DELAYS_MS[attempt]))
}

/** Runs the fetches not asked for yet, a few at a time; one that fails is asked for again a few times (`retryLater`). */
async function fetchAll(jobs: readonly ImageFetch[], stillShown: () => boolean): Promise<void> {
  const todo = jobs.filter((job) => !requested.has(job.key))
  for (const job of todo) requested.add(job.key)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < todo.length) {
      const job = todo[next++]
      if (!(await job.run())) retryLater(job, stillShown)
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, todo.length) }, worker))
}

/**
 * Fetches the images of the shown thread's messages that have no bytes, a few at a time, and puts each
 * into its message. One that cannot be fetched is asked for again a few times, then stays a name until
 * the thread is opened again or Retry is pressed.
 */
export async function hydrateMessageImages(threadId: string, deps: MessageImageDeps = defaultDeps): Promise<void> {
  const jobs = missingImages(deps.shown().messages).map((image): ImageFetch => ({ key: keyOf(threadId, image), run: () => fetchInto(threadId, image, deps) }))
  await fetchAll(jobs, () => deps.shown().threadId === threadId)
}

/**
 * A prompt's images with their bytes, to send it again: each one that came by name only is fetched (`fetchImage`,
 * by its index). `missing` names those that could not be, in order.
 */
export async function withAllImageBytes<Image extends { name?: string; data?: string }>(
  images: readonly Image[],
  fetchImage: (index: number) => Promise<{ data: string }>
): Promise<{ images: Image[]; missing: string[] }> {
  // (`Promise.all` would type an image `Awaited<Image>`.)
  const fetched = await Promise.all(images.map(async (image, index): Promise<Image | null> => {
    if (hasBytes(image)) return image
    try {
      const bytes = await fetchImage(index)
      return hasBytes(bytes) ? { ...image, data: bytes.data } : null
    } catch {
      return null
    }
  })) as Array<Image | null>
  return {
    images: fetched.filter((image): image is Image => image !== null),
    missing: images.filter((_, index) => fetched[index] === null).map((image) => image.name || 'image')
  }
}

/** What a resend that sent nothing says, naming the images that could not come along. */
export function imagesNotSentLine(names: readonly string[]): string {
  const list = names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
  return `Not sent: ${names.length === 1 ? 'the image' : 'the images'} ${list} couldn't be loaded. Try again.`
}

export interface QueuedImageDeps {
  fetchImage: (threadId: string, queueItemId: string, index: number) => Promise<ImageBytes>
}

const queuedDefaultDeps: QueuedImageDeps = {
  fetchImage: (threadId, queueItemId, index) => window.mousse.threads.queueImage(threadId, queueItemId, index)
}

/**
 * The bytes fetched for images of the shown thread's queued messages, by `queuedKey`. Every change to a queue sends it
 * whole, with the images past its preview budget by name again, so the bytes are kept here rather than in the list:
 * only the shown thread's, and only for messages still in its list.
 */
const queuedBytes = new Map<string, ImageBytes>()
let queuedShown: { threadId: string; ids: Set<string> } | null = null
let queuedVersion = 0
const queuedListeners = new Set<() => void>()
const QUEUE_KEY = ':queue:'
const queuedKey = (threadId: string, queueItemId: string, index: number) => `${threadId}${QUEUE_KEY}${queueItemId}:${index}`

/** The thread and the queued message of a `queuedKey`; a thread of another computer has a colon in its id. */
function queuedKeyOwner(key: string): { threadId: string; itemId: string } {
  const at = key.lastIndexOf(QUEUE_KEY)
  const rest = key.slice(at + QUEUE_KEY.length)
  return { threadId: key.slice(0, at), itemId: rest.slice(0, rest.lastIndexOf(':')) }
}

function queuedChanged(): void {
  queuedVersion += 1
  for (const listener of queuedListeners) listener()
}

/** For `useSyncExternalStore`: called when the kept bytes of queued images change. */
export function subscribeQueuedImages(listener: () => void): () => void {
  queuedListeners.add(listener)
  return () => { queuedListeners.delete(listener) }
}

/** Changes each time the kept bytes of queued images change. */
export function queuedImagesVersion(): number {
  return queuedVersion
}

/**
 * The queue shown now: `threadId`'s list (none: null). Bytes kept for another thread, or for a message no longer in
 * the list, are dropped, and what was asked for them is forgotten, so showing them again asks again.
 */
export function showQueuedImagesOf(threadId: string | null, items: readonly Pick<QueuedMessage, 'id'>[]): void {
  const shown = threadId ? { threadId, ids: new Set(items.map((item) => item.id)) } : null
  queuedShown = shown
  const kept = (key: string) => {
    const owner = queuedKeyOwner(key)
    return shown !== null && owner.threadId === shown.threadId && shown.ids.has(owner.itemId)
  }
  for (const key of requested) if (key.includes(QUEUE_KEY) && !kept(key)) requested.delete(key)
  let dropped = false
  for (const key of queuedBytes.keys()) {
    if (kept(key)) continue
    queuedBytes.delete(key)
    dropped = true
  }
  if (dropped) queuedChanged()
}

/** The queued messages with the bytes fetched for their images that came by name only; the same objects when there are none. */
export function withQueuedImageBytes<T extends Pick<QueuedMessage, 'id' | 'images'>>(threadId: string, items: readonly T[]): T[] {
  if (!queuedBytes.size) return items as T[]
  return items.map((item) => {
    if (!item.images?.some((image) => !hasBytes(image))) return item
    let filled = false
    const images = item.images.map((image, index) => {
      if (hasBytes(image)) return image
      const bytes = queuedBytes.get(queuedKey(threadId, item.id, index))
      // Only to the image they were fetched for.
      if (!bytes || bytes.name !== image.name || bytes.mimeType !== image.mimeType) return image
      filled = true
      return { ...image, data: bytes.data }
    })
    return filled ? { ...item, images } : item
  })
}

/**
 * Fetches the images of the shown thread's queued messages that came by name only (a queue past its preview budget,
 * or a thread of another computer), a few at a time, and keeps their bytes for `withQueuedImageBytes`. One that cannot
 * be fetched is asked for again a few times, then stays a name until the thread is opened again. Call
 * `showQueuedImagesOf` with the same list first.
 */
export async function hydrateQueuedImages(threadId: string, items: readonly QueuedMessage[], deps: QueuedImageDeps = queuedDefaultDeps): Promise<void> {
  const stillShown = () => queuedShown?.threadId === threadId
  const jobs: ImageFetch[] = []
  for (const item of items) {
    // A message still on its way has its bytes, and the service does not know its id yet.
    if (isOptimisticQueueItem(item)) continue
    item.images?.forEach((image, index) => {
      const key = queuedKey(threadId, item.id, index)
      if (hasBytes(image) || queuedBytes.has(key)) return
      jobs.push({
        key,
        run: async () => {
          try {
            const bytes = await deps.fetchImage(threadId, item.id, index)
            // The thread or the message is no longer shown: `showQueuedImagesOf` forgot it, so it is asked for again
            // when it is shown again.
            if (!stillShown() || !queuedShown?.ids.has(item.id)) return true
            queuedBytes.set(key, { name: image.name, mimeType: image.mimeType, data: bytes.data })
            queuedChanged()
            return true
          } catch {
            return false
          }
        }
      })
    })
  }
  await fetchAll(jobs, stillShown)
}

/** Forgets what was asked for. Tests start clean. */
export function resetMessageImageRequests(): void {
  requested.clear()
  queuedBytes.clear()
  queuedShown = null
  for (const timer of retryTimers.values()) clearTimeout(timer)
  retryTimers.clear()
}

/**
 * Forgets what was asked for of one thread, so opening it again, or pressing Retry, asks again for the images
 * that could not be fetched (the other computer was offline). Images already fetched are kept by the transcript.
 */
export function forgetMessageImageRequests(threadId: string): void {
  for (const key of requested) if (key.startsWith(`${threadId}:`)) requested.delete(key)
  for (const [key, timer] of retryTimers) {
    if (!key.startsWith(`${threadId}:`)) continue
    clearTimeout(timer)
    retryTimers.delete(key)
  }
}
