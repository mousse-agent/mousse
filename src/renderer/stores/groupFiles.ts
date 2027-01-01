import { createStore } from 'zustand/vanilla'
import { attachmentFileName } from '../../shared/bots/personal/attachments'
import { GROUP_FILE_CHUNK, isGroupFileName, isGroupFileType, isGroupPicture, type GroupDraftFile, type GroupFileCalls, type GroupMessageFile } from '../../shared/groupFiles'
import { pastedSecretShape } from '../../shared/secretShapes'
import type { AttachedFile } from '../components/ChatComposer'
import { withoutPhotoDetails } from '../lib/photoDetails'
import { base64ToBytes, bytesToBase64 } from '../speechRelay/audioEncoding'

type Call = <M extends keyof GroupFileCalls>(method: M, input: GroupFileCalls[M][0]) => Promise<GroupFileCalls[M][1]>
type Place = { groupId: string; channelId: string }
/** What the person should know before others get a file: a long paste holds a `key`, or a photo may say its `place`. */
export type FileWarning = 'key' | 'place'
/** A file in a message box: being sealed on this computer, ready to go with a message, or not taken (`code`). */
export type BoxFile = { attached: AttachedFile } & ({ state: 'adding' } | { state: 'ready'; file: GroupDraftFile; warning?: FileWarning } | { state: 'failed'; code?: string })
export type PictureOf = Place & { messageId: string; file: GroupMessageFile }

/** Pictures up to this size show by themselves; a larger one when it is asked for. */
export const SHOWN_BY_ITSELF = 10 * 1024 * 1024
/** How much of the pictures read is kept, so scrolling back does not read them again. The newest one always is. */
const KEPT_BYTES = 128 * 1024 * 1024
const KEPT_PREVIEWS = 40
const NONE: readonly BoxFile[] = []

const failed = (code: string) => Object.assign(new Error(), { code })
const nameFor = (name: string) => {
  let safe = attachmentFileName(name)
  while (!isGroupFileName(safe)) safe = [...safe].slice(0, -1).join('') || 'file'
  return safe
}

/** The files of one profile's Groups: those in its message boxes, and what was read of those in messages. */
export function createGroupFiles(
  call: Call,
  /** Whether the Group's client can take files at all: only a message it knows again after a restart has any. */
  can: () => boolean = () => true
) {
  const store = createStore(() => ({
    boxes: new Map<string, readonly BoxFile[]>(),
    /** Whether a Group takes files, as it said last. Without an entry it is not known. */
    offered: new Map<string, boolean>()
  }))
  /** This window's own copy of a file it sent, by `fileId`, until the message is read back. */
  const previews = new Map<string, string>()
  /** Pictures read, least recently shown first. */
  const pictures = new Map<string, { of: PictureOf; url: string; blob: Blob }>()
  const reading = new Map<string, Promise<string>>()
  /** How often a channel, its Group or the account was lost: what was asked before that is not shown. */
  const losses = new Map<string, number>()
  const scope = (groupId = '', channelId = '') => groupId + '/' + channelId
  const holds = ({ groupId, channelId }: Partial<Place>) =>
    [scope(), scope(groupId), scope(groupId, channelId)].map((at) => losses.get(at) ?? 0).join()
  /**
   * The Groups being asked whether they take files. `again`: something changed since, so that answer does not count.
   * `word`: the service said something since, so a failed answer is asked for once more.
   */
  const asking = new Map<string, { again: boolean; word: boolean }>()
  let line: Promise<unknown> = Promise.resolve()

  const list = (box: string) => store.getState().boxes.get(box) ?? NONE
  const find = (box: string, id: string) => list(box).find((one) => one.attached.id === id)
  function put(box: string, files: readonly BoxFile[]) {
    const boxes = new Map(store.getState().boxes)
    if (files.length) boxes.set(box, files)
    else boxes.delete(box)
    store.setState({ boxes })
  }
  const change = (box: string, id: string, next: (one: BoxFile) => BoxFile) =>
    put(box, list(box).map((one) => (one.attached.id === id ? next(one) : one)))
  const unstage = (fileId: string) => void call('groups.files.unstage', { fileId }).catch(() => undefined)

  /** Seals the file a piece at a time, so a large one is never in memory whole. One file after the other. */
  function add(box: string, place: Place, owner: string | undefined, id: string) {
    const wanted = () => find(box, id)?.state === 'adding'
    line = line.then(async () => {
      if (!wanted()) return
      const { attached } = find(box, id)!
      let fileId: string | undefined
      try {
        if (owner === undefined) throw failed('owner_unknown')
        const { file: source, left } = await withoutPhotoDetails(attached.file)
        // A long paste is a file, so the message box itself never sees the key in it.
        const warning: FileWarning | undefined = attached.pastedText && pastedSecretShape(await source.text()) ? 'key' : left ? 'place' : undefined
        const info = { name: nameFor(attached.label ? `${attached.label}.txt` : source.name), type: isGroupFileType(source.type) ? source.type : 'application/octet-stream', size: String(source.size) }
        if (!wanted()) return
        ;({ fileId } = await call('groups.files.stage', { ...place, owner, ...info }))
        for (let at = 0; at < source.size; at += GROUP_FILE_CHUNK) {
          if (!wanted()) return unstage(fileId)
          const bytes = new Uint8Array(await source.slice(at, at + GROUP_FILE_CHUNK).arrayBuffer())
          await call('groups.files.write', { fileId, offset: String(at), data: bytesToBase64(bytes) })
        }
        if (!wanted()) return unstage(fileId)
        const file = { ...info, fileId }
        change(box, id, ({ attached }) => ({ attached, state: 'ready', file, ...(warning ? { warning } : {}) }))
      } catch (error) {
        if (fileId) unstage(fileId)
        // A file that was moved, deleted or is a folder can't be read (`NotFoundError`, `NotReadableError`).
        const code = (error as { code?: unknown } | null)?.code
        if (wanted()) change(box, id, ({ attached }) => ({ attached, state: 'failed', code: typeof code === 'string' ? code : 'unreadable' }))
      }
    })
  }

  const release = (one: BoxFile) => {
    if (one.state === 'ready') unstage(one.file.fileId)
    if (one.attached.previewUrl) URL.revokeObjectURL(one.attached.previewUrl)
  }

  const drop = (box: string, gone: readonly BoxFile[]) => {
    for (const one of gone) release(one)
    put(box, list(box).filter((one) => !gone.includes(one)))
  }

  /** The bytes of a file of a message, in order. `wanted`: asked before each piece. */
  async function read({ groupId, channelId, messageId, file }: PictureOf, type: string, wanted: () => boolean): Promise<Blob> {
    const since = holds({ groupId, channelId })
    const lost = () => since !== holds({ groupId, channelId })
    const size = Number(file.size)
    const parts: Blob[] = []
    for (let at = 0; ; ) {
      if (lost() || !wanted()) throw failed('withdrawn')
      const piece = await call('groups.files.read', { groupId, channelId, messageId, index: file.index, offset: String(at) })
      if (piece.size !== file.size || piece.sha256 !== file.sha256) throw failed('trust_failed')
      const bytes = base64ToBytes(piece.data)
      // In a Blob the browser can keep it on disk: a large file does not fill this window's memory.
      parts.push(new Blob([bytes]))
      at += bytes.length
      if (!piece.more) {
        if (lost() || !wanted()) throw failed('withdrawn')
        if (at !== size) throw failed('unavailable')
        return new Blob(parts, { type })
      }
    }
  }
  const pictureKey = ({ groupId, channelId, messageId, file }: PictureOf) => [groupId, channelId, messageId, file.index].join('/')

  return {
    store,
    list,
    /** Whether this client can send files at all, whatever the Group takes. */
    can,
    /**
     * Asks whether the Group takes files, one question at a time. A failed read says nothing: it is not known then, and
     * nothing is offered on it. `word`: asked only because the service said something, which leaves a good answer that is
     * on its way as it is. In a busy channel no answer would ever count otherwise.
     */
    async ask(groupId: string, word = false): Promise<void> {
      if (!can()) return
      const running = asking.get(groupId)
      if (running) return void (running[word ? 'word' : 'again'] = true)
      const question = { again: false, word: false }
      asking.set(groupId, question)
      try {
        do {
          question.again = question.word = false
          const since = holds({ groupId })
          const answer = await call('groups.files.offered', { groupId }).catch(() => undefined)
          // Access was lost meanwhile: what was answered is of before that.
          question.again ||= since !== holds({ groupId }) || (!answer && question.word)
          if (question.again) continue
          if (store.getState().offered.get(groupId) === answer?.offered) continue
          const offered = new Map(store.getState().offered)
          if (answer) offered.set(groupId, answer.offered)
          else offered.delete(groupId)
          store.setState({ offered })
        } while (question.again)
      } finally {
        asking.delete(groupId)
      }
    },
    /** The box holds these now. `owner`: whose Groups these are. */
    set(box: string, place: Place, owner: string | undefined, next: readonly AttachedFile[]) {
      const before = list(box)
      const ids = new Set(next.map((attached) => attached.id))
      for (const one of before) if (!ids.has(one.attached.id)) release(one)
      put(box, next.map((attached) => before.find((one) => one.attached.id === attached.id) ?? { attached, state: 'adding' }))
      for (const { id } of next) if (!before.some((one) => one.attached.id === id)) add(box, place, owner, id)
    },
    retry(box: string, place: Place, owner: string | undefined) {
      for (const one of list(box)) {
        if (one.state !== 'failed') continue
        change(box, one.attached.id, ({ attached }) => ({ attached, state: 'adding' }))
        add(box, place, owner, one.attached.id)
      }
    },
    /** What a message sent now takes along, or undefined while some of it is not ready. */
    ready(box: string): GroupDraftFile[] | undefined {
      const files = list(box).flatMap((one) => (one.state === 'ready' ? [one.file] : []))
      return files.length === list(box).length ? files : undefined
    },
    /** A message has these now, and their box no more. */
    taken(box: string, files: readonly GroupDraftFile[]) {
      const ids = new Set(files.map((file) => file.fileId))
      for (const one of list(box)) {
        if (one.state !== 'ready' || !ids.has(one.file.fileId) || !one.attached.previewUrl) continue
        previews.set(one.file.fileId, one.attached.previewUrl)
      }
      while (previews.size > KEPT_PREVIEWS) {
        const [oldest, url] = previews.entries().next().value!
        previews.delete(oldest)
        URL.revokeObjectURL(url)
      }
      put(box, list(box).filter((one) => one.state !== 'ready' || !ids.has(one.file.fileId)))
    },
    preview: (fileId: string) => previews.get(fileId),
    /** The picture as an address this window can draw. It is read once, and again only after it was let go of. */
    picture(of: PictureOf): Promise<string> {
      const key = pictureKey(of)
      const kept = pictures.get(key)
      if (kept) {
        pictures.delete(key)
        pictures.set(key, kept)
        return Promise.resolve(kept.url)
      }
      const running = reading.get(key)
      if (running) return running
      if (!isGroupPicture(of.file)) return Promise.reject(failed('invalid_request'))
      const work = read(of, of.file.type, () => true)
        .then((blob) => {
          const url = URL.createObjectURL(blob)
          pictures.set(key, { of, url, blob })
          let bytes = [...pictures.values()].reduce((sum, one) => sum + one.blob.size, 0)
          for (const [other, one] of [...pictures]) {
            if (bytes <= KEPT_BYTES || other === key) break
            bytes -= one.blob.size
            pictures.delete(other)
            URL.revokeObjectURL(one.url)
          }
          return url
        })
        .finally(() => reading.get(key) === work && reading.delete(key))
      reading.set(key, work)
      return work
    },
    /** The picture, while it is kept. */
    shown: (of: PictureOf) => pictures.get(pictureKey(of))?.url,
    /** The files of a message that is being removed, those that could still be read. */
    async keep(place: Place & { messageId: string }, files: readonly GroupMessageFile[]): Promise<File[]> {
      const found = await Promise.all(
        files.map(async (file) => {
          const of = { ...place, file }
          const blob = pictures.get(pictureKey(of))?.blob ?? (await read(of, file.type, () => true).catch(() => undefined))
          return blob && new File([blob], file.name, { type: file.type })
        })
      )
      return found.filter((file) => file !== undefined)
    },
    /** Puts these into a box beside what it holds. */
    add(box: string, place: Place, owner: string | undefined, files: readonly File[]) {
      const more = files.map((file) => ({ id: crypto.randomUUID(), file, ...(isGroupPicture(file) ? { previewUrl: URL.createObjectURL(file) } : {}) }))
      this.set(box, place, owner, [...list(box).map((one) => one.attached), ...more])
    },
    /** The whole file, never as a type this window would run or draw. */
    download: (of: PictureOf, wanted: () => boolean) => read(of, 'application/octet-stream', wanted),
    /** Access to a channel, to a Group (no `channelId`) or the account (no `groupId`) was lost. */
    forget(groupId?: string, channelId?: string) {
      const at = scope(groupId, channelId)
      losses.set(at, (losses.get(at) ?? 0) + 1)
      reading.clear()
      for (const [key, { of, url }] of [...pictures]) {
        if ((groupId ?? of.groupId) !== of.groupId || (channelId ?? of.channelId) !== of.channelId) continue
        pictures.delete(key)
        URL.revokeObjectURL(url)
      }
      if (groupId === undefined) {
        for (const url of previews.values()) URL.revokeObjectURL(url)
        previews.clear()
        store.setState({ offered: new Map() })
      }
    },
    /** The boxes that `gone` names are no longer the person's to write in. */
    clear(gone: (box: string) => boolean) {
      for (const [box, files] of [...store.getState().boxes]) if (gone(box)) drop(box, files)
    }
  }
}
export type GroupFiles = ReturnType<typeof createGroupFiles>
