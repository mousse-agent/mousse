import { useEffect, useState } from 'react'
import type { FileAsset } from '../../shared/types'
import { SHOWN_IMAGE_TYPES } from '../../shared/replyImages'
import { PICTURE_IDLE, nextPicture, pictureFailure, type PictureEvent, type PictureLoad } from './pictureLoad'
import { useComputersStore } from './computers'
import { parseQualifiedId } from '../../shared/threadRef'

/**
 * The pictures of other computers this window shows, and those its own threads' replies show by path, each in one state
 * (`pictureLoad.ts`), kept by a key its caller makes (a thread's reply and path, a bot and its file's place), each starting
 * with `thread\n` or `bot\n` and the id of the thread or bot, qualified (`<node>:<id>`) for one of another computer. A
 * read that fails for a passing reason is read again after a wait; one that can't succeed says why and is read again when asked (`againPictures`: its chat read again; `lookAgain`: its
 * thread opened again) or when its computer comes back online (`followComputers`).
 */

/** The waits before each read again after a passing failure. */
const RETRY_DELAYS_MS = [1000, 4000]
/** Reads under way at once: the rest wait their turn instead of being refused by a busy computer. */
const AT_ONCE = 2
/**
 * Pictures from the web (`webPictures.ts`) wait in a line of their own: a slow web server never holds up a picture of
 * another computer, nor the other way round.
 */
const WEB_AT_ONCE = 4
/** Pictures of this computer's own threads wait for no other computer. */
const HERE_AT_ONCE = 4

const states = new Map<string, PictureLoad>()
/** How each picture is read, as its first look gave it. */
const readers = new Map<string, () => Promise<FileAsset>>()
const timers = new Map<string, ReturnType<typeof setTimeout>>()
const listeners = new Set<() => void>()
interface Line { running: number; waiting: Array<() => void>; atOnce: number }
const lines: Record<'here' | 'computer' | 'web', Line> = {
  here: { running: 0, waiting: [], atOnce: HERE_AT_ONCE },
  computer: { running: 0, waiting: [], atOnce: AT_ONCE },
  web: { running: 0, waiting: [], atOnce: WEB_AT_ONCE }
}
/** A picture from the web: its key names it so (`webPictureKey`). */
export const isWebPictureKey = (key: string): boolean => key.includes('\nweb\n')
/**
 * Pictures shown from a copy that may be older than the bytes asked for (its computer could not be asked): read again,
 * the picture shown staying until the new one is read, when their chat or computer is back (`againPictures`).
 */
const unsure = new Set<string>()
/** Unsure pictures being read again (`readAgain`): one read at a time per picture, so an older one never lands last. */
const rereading = new Set<string>()
/** Bumped by `resetRemotePictures`: a read begun before keeps nothing. */
let generation = 0

/** What a picture's file was when read. */
export type PictureStamp = Pick<FileAsset, 'size' | 'mtimeMs'>
/** What each shown picture's file was when read, for a picture whose file is checked again (`checkPicture`). */
const stamps = new Map<string, PictureStamp>()
const stampOf = ({ size, mtimeMs }: FileAsset): PictureStamp => ({ size, mtimeMs })
/**
 * Addresses an open preview shows (`holdPictureUrls`), with how many previews hold each: a preview keeps the set it
 * opened with, so an address a newer read replaces is freed only once no preview holds it (`replacedHeld`).
 */
const held = new Map<string, number>()
const replacedHeld = new Set<string>()

/** Frees the address of a picture a newer read replaced, or once no open preview holds it. */
function freeReplaced(url: string): void {
  if (held.has(url)) replacedHeld.add(url)
  else URL.revokeObjectURL(url)
}

/** Keeps `urls` readable while a preview shows them; the returned call lets them go (the preview closed). */
export function holdPictureUrls(urls: readonly string[]): () => void {
  const mine = [...new Set(urls)]
  for (const url of mine) held.set(url, (held.get(url) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    for (const url of mine) {
      const left = (held.get(url) ?? 1) - 1
      if (left > 0) {
        held.set(url, left)
        continue
      }
      held.delete(url)
      if (replacedHeld.delete(url)) URL.revokeObjectURL(url)
    }
  }
}

export function pictureState(key: string): PictureLoad {
  return states.get(key) ?? PICTURE_IDLE
}

/** The picture's address once shown. */
export function pictureUrl(key: string): string | undefined {
  const state = states.get(key)
  return state?.step === 'ready' ? state.url : undefined
}

async function turn<T>(key: string, run: () => Promise<T>): Promise<T> {
  const line = lines[isWebPictureKey(key) ? 'web' : nodeOf(key) ? 'computer' : 'here']
  if (line.running >= line.atOnce) await new Promise<void>((go) => line.waiting.push(go))
  const owner = generation
  line.running += 1
  try {
    return await run()
  } finally {
    // A read begun before a reset counts toward nothing after it.
    if (owner === generation) {
      line.running -= 1
      line.waiting.shift()?.()
    }
  }
}

/** Takes one step, and reads or waits as the new state says. */
function step(key: string, event: PictureEvent): void {
  const was = pictureState(key)
  const next = nextPicture(was, event)
  if (next === was) return
  states.set(key, next)
  for (const listener of listeners) listener()
  if (next.step === 'loading') void read(key)
  if (next.step === 'waiting') {
    timers.set(key, setTimeout(() => {
      timers.delete(key)
      step(key, { type: 'due' })
    }, RETRY_DELAYS_MS[next.attempt] ?? RETRY_DELAYS_MS.at(-1)))
  }
}

async function read(key: string): Promise<void> {
  const reader = readers.get(key)
  if (!reader) return
  const owner = generation
  try {
    const asset = await turn(key, reader)
    if (owner !== generation) return
    if (!SHOWN_IMAGE_TYPES.has(asset.mimeType)) return step(key, { type: 'failed', reason: 'not_picture' })
    const bytes = Uint8Array.from(asset.data)
    stamps.set(key, stampOf(asset))
    step(key, { type: 'loaded', url: URL.createObjectURL(new Blob([bytes.buffer], { type: asset.mimeType })) })
  } catch (error) {
    if (owner !== generation) return
    const reason = pictureFailure(error)
    // Lost on the way to a computer this window shows as online: no turn to online may follow to read it again
    // (`followComputers`), so it is as passing as a busy one.
    step(key, { type: 'failed', reason, passing: reason === 'offline' && isOnline(key) })
  }
}

/** The pictures of the computer `node` (its threads' and its bots') that could not be shown are read again now. */
export function againPicturesOf(node: string): void {
  againPictures(`thread\n${node}:`)
  againPictures(`bot\n${node}:`)
}

/** The other computer a picture is on; undefined for one of a thread of this computer. */
const nodeOf = (key: string): string | undefined => parseQualifiedId(key.split('\n')[1] ?? '')?.node

/** Whether the computer a picture is on is shown as online now. */
function isOnline(key: string): boolean {
  const node = nodeOf(key)
  return node !== undefined && useComputersStore.getState().statuses[node]?.kind === 'online'
}

let following = false

/** A computer whose status turns online (stage 2's pushed status) has its pictures that could not be shown read again. */
function followComputers(): void {
  if (following) return
  following = true
  useComputersStore.subscribe((state, before) => {
    if (state.statuses === before.statuses) return
    for (const [node, status] of Object.entries(state.statuses)) {
      if (status.kind === 'online' && before.statuses[node]?.kind !== 'online') againPicturesOf(node)
    }
  })
}

/** Asks for the picture of `key`, read with `reader`; a picture already shown, being read or given up on is left. */
export function loadPicture(key: string, reader: () => Promise<FileAsset>): void {
  followComputers()
  if (!readers.has(key)) readers.set(key, reader)
  step(key, { type: 'start' })
}

/** The picture of `key` is looked at anew (its thread opened again): one given up on is read again. */
export function lookAgain(key: string): void {
  if (states.get(key)?.step === 'failed') step(key, { type: 'again' })
}

/** Marks the picture of `key` as shown from a copy that may be older than asked for (`unsure`). */
export function pictureUnsure(key: string): void {
  unsure.add(key)
}

/** Whether the picture of `key` was shown from such a copy and not read again since. */
export const isPictureUnsure = (key: string): boolean => unsure.has(key)

/**
 * Reads a picture shown from an unsure copy again, keeping it shown until the new one is read. With `reader`, one that
 * answers null while the file is unchanged (`checkPicture`).
 */
async function readAgain(key: string, reader: (() => Promise<FileAsset | null>) | undefined = readers.get(key)): Promise<void> {
  if (!reader || rereading.has(key)) return
  unsure.delete(key)
  rereading.add(key)
  const owner = generation
  try {
    const asset = await turn(key, reader)
    const was = states.get(key)
    if (!asset || owner !== generation || was?.step !== 'ready' || !SHOWN_IMAGE_TYPES.has(asset.mimeType)) return
    states.set(key, { step: 'ready', url: URL.createObjectURL(new Blob([Uint8Array.from(asset.data).buffer], { type: asset.mimeType })) })
    stamps.set(key, stampOf(asset))
    for (const listener of listeners) listener()
    freeReplaced(was.url)
  } catch {
    // Still not read: the picture shown stays, and is tried again on the next look back.
    if (owner === generation) unsure.add(key)
  } finally {
    if (owner === generation) rereading.delete(key)
  }
}

/**
 * Asks whether the file of a shown picture changed since it was read: `check`, given what it was, answers null while
 * it still matches, else the file as it is now. As a read again (`readAgain`): the picture shown stays while asked,
 * one at a time per picture, and one not answered is read again when its computer is back.
 */
export function checkPicture(key: string, check: (known: PictureStamp) => Promise<FileAsset | null>): void {
  const known = stamps.get(key)
  if (!known || isWebPictureKey(key) || states.get(key)?.step !== 'ready') return
  void readAgain(key, () => check(known))
}

/**
 * The pictures whose keys start with `prefix` that could not be shown are read again now, and those shown from a copy
 * that may be older than asked for (`pictureUnsure`).
 */
export function againPictures(prefix: string): void {
  for (const key of [...unsure]) if (key.startsWith(prefix) && states.get(key)?.step === 'ready') void readAgain(key)
  for (const [key, state] of [...states]) {
    if (!key.startsWith(prefix) || (state.step !== 'failed' && state.step !== 'waiting')) continue
    const timer = timers.get(key)
    if (timer) clearTimeout(timer)
    timers.delete(key)
    step(key, { type: 'again' })
  }
}

/**
 * The state of the picture of `key`, read with `reader` once it is `near` the view (`useNearViewport`): a picture far
 * down a long chat is not read until the chat is scrolled toward it.
 */
export function usePicture(key: string, reader: () => Promise<FileAsset>, near = true): PictureLoad {
  const [state, setState] = useState(() => pictureState(key))
  useEffect(() => {
    const update = () => setState(pictureState(key))
    listeners.add(update)
    update()
    if (near) loadPicture(key, reader)
    return () => { listeners.delete(update) }
    // The reader is the key's: a new one for the same key reads nothing new.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, near])
  return state
}

/**
 * The addresses of several pictures by their keys, each read as `usePicture` reads one. One not shown (yet) is left out.
 * The same map until one of them changes.
 */
export function usePictures(readers: ReadonlyMap<string, () => Promise<FileAsset>>, near = true): ReadonlyMap<string, string> {
  const shown = () => new Map([...readers.keys()].flatMap((key) => { const url = pictureUrl(key); return url ? [[key, url] as const] : [] }))
  const [urls, setUrls] = useState<ReadonlyMap<string, string>>(shown)
  useEffect(() => {
    const update = () => setUrls((was) => {
      const now = shown()
      return now.size === was.size && [...now].every(([key, url]) => was.get(key) === url) ? was : now
    })
    listeners.add(update)
    update()
    if (near) for (const [key, reader] of readers) loadPicture(key, reader)
    return () => { listeners.delete(update) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readers, near])
  return urls
}

/** The originals read for the preview (`originalUrl`), the newest few kept. */
const originals = new Map<string, Promise<string | undefined>>()
const ORIGINALS_KEPT = 8

/**
 * The picture of `key` as its file is, read with `read` once the preview opens it: the chat shows a smaller drawing of
 * it (`bots.chat.file`'s and `bots.chat.webPicture`'s `width`), and never reads the whole picture for the chat.
 */
export function originalUrl(key: string, read: () => Promise<FileAsset>): Promise<string | undefined> {
  const known = originals.get(key)
  if (known) return known
  const owner = generation
  const work = read().then((asset) => {
    if (owner !== generation || !SHOWN_IMAGE_TYPES.has(asset.mimeType)) return undefined
    return URL.createObjectURL(new Blob([Uint8Array.from(asset.data).buffer], { type: asset.mimeType }))
  }, () => {
    originals.delete(key)
    return undefined
  })
  originals.set(key, work)
  while (originals.size > ORIGINALS_KEPT) {
    const [oldest, url] = originals.entries().next().value!
    originals.delete(oldest)
    void url.then((gone) => { if (gone) URL.revokeObjectURL(gone) })
  }
  return work
}

/** Forgets every picture (a profile switch); tests start clean. */
export function resetRemotePictures(): void {
  generation += 1
  for (const state of states.values()) if (state.step === 'ready') URL.revokeObjectURL(state.url)
  for (const timer of timers.values()) clearTimeout(timer)
  for (const url of replacedHeld) URL.revokeObjectURL(url)
  replacedHeld.clear()
  states.clear()
  stamps.clear()
  readers.clear()
  unsure.clear()
  rereading.clear()
  timers.clear()
  for (const url of originals.values()) void url.then((gone) => { if (gone) URL.revokeObjectURL(gone) })
  originals.clear()
  for (const line of Object.values(lines)) {
    line.waiting.length = 0
    line.running = 0
  }
}
