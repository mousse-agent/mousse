import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { handedFilesOf, type HandedFile, type HandedFileState } from '../../../shared/handedFiles'
import { REPLY_IMAGE_MAX_BYTES } from '../../../shared/replyImages'
import { formatBytes } from '../../../shared/storage'
import { isQualifiedId } from '../../../shared/threadRef'
import { FileExtIcon } from '../../chat/components/agent-elements/icons/file-ext-icon'
import { useImageGallery } from '../../chat/components/agent-elements/image-gallery'
import { ImageLightbox } from '../../chat/components/agent-elements/image-lightbox'
import { MessageFileTile } from '../../chat/components/agent-elements/message-file-tile'
import { MessageVideoModal, MessageVideoTile } from '../../chat/components/agent-elements/message-video'
import { TranscriptThread } from '../../chat/components/agent-elements/thread-images'
import { useNearViewport } from '../../lib/nearViewport'
import { useAppStore } from '../../stores/appStore'
import { openFileInPanel } from '../../utils/chatLinks'
import { viewKindForPath } from '../../utils/fileEditor'
import { botFileKind } from '../bots/botFileKinds'
import { useBotFileMenu } from '../bots/botFileMenu'
import { botFileImageUrl, useFileImage } from '../bots/BotImages'
import { showToast } from '../ui/Toast'
import { onHandedFileRead } from './handedFileReads'

/**
 * The files a turn's model handed the person (`files_attach`, docs/plans/handed-files.md), under its reply as the same
 * tiles a sent message's files have, all one size: a video's frame, a picture, a PDF's first page, a sound's Play
 * button, any other file's icon. A click plays a video over the chat, opens a picture large, plays a sound in its tile,
 * and opens anything else in the thread's Files panel. A file is read for its tile only once it is known to still be
 * the one handed (`previewable`): until then, or when it isn't, the tile shows its icon. A file of another computer's
 * thread is never read for its tile; it opens read-only in Files, from a copy read from that computer by the reply and the file's id (`HandedFileTab`). A
 * tile says when its file changed since it was handed, or is no longer there (and then does not open). Nothing here
 * reads a path out of the reply's words.
 */

export function isHandedFilesPart(value: unknown): value is { type: 'data-handed-files'; id?: string; data: HandedFile[] } {
  return typeof value === 'object' && value !== null && (value as { type?: unknown }).type === 'data-handed-files'
}

/** How long a reply's file states are taken as current: a list scrolled back and forth asks once. */
const STATES_FRESH_MS = 30_000
const known = new Map<string, { at: number; states: Promise<Map<string, HandedFileState>> }>()
/** What each file was when last looked at, by its id. */
const lastStates = new Map<string, HandedFileState>()

/** Whether a file is still where it was handed, so its path may be read for a preview; not before that is known. */
const previewable = (state: HandedFileState | undefined): boolean => state === 'ready' || state === 'changed'

/** The picture of a handed file as its tile shows it, once read; none for a file its tile shows no picture of. */
export function handedPictureUrl(file: HandedFile): string | undefined {
  return previewable(lastStates.get(file.id)) ? botFileImageUrl(file.path) : undefined
}

/** Forgets what was read of every reply's file states (tests). */
export function forgetHandedFileStates(): void {
  known.clear()
  lastStates.clear()
}

/** `ids` are the reply's files, joined: one handed later in the same reply is looked at too, not taken from before. */
function readStates(threadId: string, messageId: string, ids: string, again: boolean): Promise<Map<string, HandedFileState>> {
  const key = `${threadId}\n${messageId}\n${ids}`
  const held = known.get(key)
  if (held && !again && Date.now() - held.at < STATES_FRESH_MS) return held.states
  const read = window.mousse?.threads?.handedFileStates
  const states = (read ? read(threadId, messageId) : Promise.resolve({ files: [] }))
    .then(({ files }) => {
      for (const file of files) lastStates.set(file.id, file.state)
      return new Map(files.map((file) => [file.id, file.state] as const))
    })
  // A failed read says nothing of the files: the chips show as handed, and the next showing asks again.
  states.catch(() => { if (known.get(key)?.states === states) known.delete(key) })
  known.set(key, { at: Date.now(), states })
  return states
}

/**
 * What each file of a reply is now; read after the chips are drawn, never holding them up. `refresh` reads it again
 * and answers with what it read (undefined when it couldn't be read).
 */
function useHandedFileStates(threadId: string | null, messageId: string | undefined, ids: string): [Map<string, HandedFileState>, () => Promise<Map<string, HandedFileState> | undefined>] {
  const [states, setStates] = useState<Map<string, HandedFileState>>(() => new Map())
  const live = useRef(true)
  useEffect(() => {
    live.current = true
    if (threadId && messageId) readStates(threadId, messageId, ids, false).then((read) => { if (live.current) setStates(read) }, () => undefined)
    return () => { live.current = false }
  }, [threadId, messageId, ids])
  const refresh = useCallback(async () => {
    if (!threadId || !messageId) return undefined
    try {
      const read = await readStates(threadId, messageId, ids, true)
      if (live.current) setStates(read)
      return read
    } catch {
      return undefined
    }
  }, [threadId, messageId, ids])
  // A read of one of these files in the Files panel may have found it changed or gone: ask again.
  useEffect(() => onHandedFileRead((readThreadId, readMessageId) => {
    if (readThreadId === threadId && readMessageId === messageId) void refresh()
  }), [threadId, messageId, refresh])
  return [states, refresh]
}

const MARKS: Record<Exclude<HandedFileState, 'ready'>, { tone: 'info' | 'error'; label: string; title: string }> = {
  changed: { tone: 'info', label: 'Changed since', title: 'This file changed after it was handed over.' },
  gone: { tone: 'error', label: 'No longer there', title: 'This file was moved or deleted, or its worktree was removed.' },
  unavailable: { tone: 'error', label: 'Can’t open here', title: 'The computer that has this file doesn’t let other computers read it.' }
}

/** A picture of this computer, in a tile the size of the others; its icon until it is read, or when it can't be. */
function PictureTile({ file, title, onOpen }: { file: HandedFile; title: string; onOpen(): void }) {
  const [box, setBox] = useState<HTMLElement | null>(null)
  const near = useNearViewport(box)
  const gallery = useImageGallery()
  const [open, setOpen] = useState(false)
  const url = useFileImage(file.path, near)?.url
  const image = url ? { id: url, url, filename: file.name } : undefined
  return <>
    <button ref={setBox} type="button" className="chat-video-tile chat-file-tile rounded-an-message" aria-label={`Open ${file.name}`} title={title}
      onClick={() => { if (!image) onOpen(); else if (gallery) gallery.open(image); else setOpen(true) }}>
      <span className="chat-video-frame chat-file-frame rounded-an-message-inner" aria-hidden="true">
        {url ? <img src={url} alt="" draggable={false} /> : <FileExtIcon filename={file.name} className="chat-file-icon" />}
        <span className="chat-file-details">{formatBytes(file.size)}</span>
      </span>
      <span className="chat-video-filename">{file.name}</span>
    </button>
    {image && !gallery && <ImageLightbox open={open} onClose={() => setOpen(false)} images={[image]} />}
  </>
}

function HandedFileTile({ file, state, threadId, remote, onOpen, refresh }: {
  file: HandedFile
  state: HandedFileState | undefined
  threadId: string | null
  remote: boolean
  onOpen(): void
  refresh(): Promise<Map<string, HandedFileState> | undefined>
}) {
  const [playing, setPlaying] = useState(false)
  const mark = state && state !== 'ready' ? MARKS[state] : undefined
  const local = !remote && state !== 'gone'
  const preview = !remote && previewable(state)
  const video = viewKindForPath(file.path) === 'video'
  const open = () => {
    if (state !== 'gone') return onOpen()
    // It may be back (a worktree restored, a file written again): looked at again before saying it is gone.
    void refresh().then((now) => {
      if (now && now.get(file.id) !== 'gone') onOpen()
      else showToast({ key: 'handed-file-gone', tone: 'error', message: `${file.name} is no longer there.` })
    })
  }
  // The menu of every tile; one that draws its own (`MessageFileTile`) opens the same one first.
  const { bind, menu } = useBotFileMenu({ kind: botFileKind(file.path), name: file.name, onOpen: open, ...(local ? { path: file.path } : { remote: file.path }) })
  const title = file.caption ? `${file.caption}\n${file.path}` : file.path
  const source = { path: file.path, filename: file.name }
  return (
    <div role="listitem" className="relative max-w-full" {...bind}>
      {preview && video ? <MessageVideoTile video={source} threadId={threadId} thumbnailScope="file" title={title} onOpen={() => setPlaying(true)} />
        : preview && file.type === 'image' && file.size <= REPLY_IMAGE_MAX_BYTES ? <PictureTile file={file} title={title} onOpen={open} />
        : <MessageFileTile name={file.name} path={file.path} local={preview} size={file.size} title={title} onOpen={open} />}
      {mark && <span className="composer-attachment-status-overlay composer-video-status-overlay">
        <span className="composer-attachment-status" data-tone={mark.tone} title={mark.title}>{mark.label}</span>
      </span>}
      {playing && <MessageVideoModal video={source} threadId={threadId} onClose={() => setPlaying(false)} />}
      {menu}
    </div>
  )
}

export function HandedFileChips({ files, messageId }: { files: unknown; messageId?: string }) {
  const transcriptThreadId = useContext(TranscriptThread)
  const threadId = useAppStore((state) => transcriptThreadId ?? state.activeThreadId)
  // A thread of another computer: its files are read from there, and open read-only here.
  const remote = useAppStore((state) => Boolean(threadId && (isQualifiedId(threadId) || state.threads.find((thread) => thread.id === threadId)?.node)))
  const shown = handedFilesOf(files)
  const [states, refresh] = useHandedFileStates(threadId, messageId, shown.map((file) => file.id).join(' '))
  if (!shown.length) return null
  const open = (file: HandedFile) => {
    // Read there by the reply and the file's id, wherever the file is: never by its path.
    if (remote && threadId && messageId) {
      openFileInPanel({
        path: file.path,
        threadId,
        handed: { threadId, messageId, fileId: file.id, name: file.name, path: file.path, size: file.size, type: file.type }
      })
    } else openFileInPanel({ path: file.path, ...(threadId ? { threadId } : {}) })
  }
  return (
    <div className="flex flex-wrap gap-2" role="list" aria-label={shown.length === 1 ? 'Attached file' : 'Attached files'}>
      {shown.map((file) => <HandedFileTile key={file.id} file={file} state={states.get(file.id)} threadId={threadId} remote={remote} onOpen={() => open(file)} refresh={refresh} />)}
    </div>
  )
}
