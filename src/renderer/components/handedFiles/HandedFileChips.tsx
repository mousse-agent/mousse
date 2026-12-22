import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { handedFilesOf, type HandedFile, type HandedFileState } from '../../../shared/handedFiles'
import { localImagePath, markdownImages } from '../../../shared/replyImages'
import { isQualifiedId } from '../../../shared/threadRef'
import { FileAttachment } from '../../chat/components/agent-elements/input/file-attachment'
import { TranscriptThread } from '../../chat/components/agent-elements/thread-images'
import { useAppStore } from '../../stores/appStore'
import { openFileInPanel } from '../../utils/chatLinks'
import { botFileKey } from '../bots/botFileKinds'
import { useFileLinkMenu } from '../FileLinkMenu'
import { showToast } from '../ui/Toast'
import { HandedFilePreview, handedPreviewKind } from './HandedFilePreview'
import { onHandedFileRead } from './handedFileReads'

/**
 * The files a turn's model handed the person (`files_attach`, docs/plans/handed-files.md), under its reply: a video, a
 * sound, a picture or a PDF in place (`HandedFilePreview`), anything else, or one no longer there, as a chip. A click opens the file in the thread's Files panel; for a thread of another computer it opens there read-only, from a
 * copy read from that computer by the reply and the file's id (`HandedFileTab`). A chip says when its file changed since
 * it was handed, or is no longer there (and then does not open). A right-click offers Show in folder and Copy path. Nothing here reads a path out of
 * the reply's words.
 */

export function isHandedFilesPart(value: unknown): value is { type: 'data-handed-files'; id?: string; data: HandedFile[] } {
  return typeof value === 'object' && value !== null && (value as { type?: unknown }).type === 'data-handed-files'
}

/** How long a reply's file states are taken as current: a list scrolled back and forth asks once. */
const STATES_FRESH_MS = 30_000
const known = new Map<string, { at: number; states: Promise<Map<string, HandedFileState>> }>()

/** Forgets what was read of every reply's file states (tests). */
export function forgetHandedFileStates(): void {
  known.clear()
}

function readStates(threadId: string, messageId: string, again: boolean): Promise<Map<string, HandedFileState>> {
  const key = `${threadId}\n${messageId}`
  const held = known.get(key)
  if (held && !again && Date.now() - held.at < STATES_FRESH_MS) return held.states
  const read = window.mousse?.threads?.handedFileStates
  const states = (read ? read(threadId, messageId) : Promise.resolve({ files: [] }))
    .then(({ files }) => new Map(files.map((file) => [file.id, file.state] as const)))
  // A failed read says nothing of the files: the chips show as handed, and the next showing asks again.
  states.catch(() => { if (known.get(key)?.states === states) known.delete(key) })
  known.set(key, { at: Date.now(), states })
  return states
}

/**
 * What each file of a reply is now; read after the chips are drawn, never holding them up. `refresh` reads it again
 * and answers with what it read (undefined when it couldn't be read).
 */
function useHandedFileStates(threadId: string | null, messageId: string | undefined): [Map<string, HandedFileState>, () => Promise<Map<string, HandedFileState> | undefined>] {
  const [states, setStates] = useState<Map<string, HandedFileState>>(() => new Map())
  const live = useRef(true)
  useEffect(() => {
    live.current = true
    if (threadId && messageId) readStates(threadId, messageId, false).then((read) => { if (live.current) setStates(read) }, () => undefined)
    return () => { live.current = false }
  }, [threadId, messageId])
  const refresh = useCallback(async () => {
    if (!threadId || !messageId) return undefined
    try {
      const read = await readStates(threadId, messageId, true)
      if (live.current) setStates(read)
      return read
    } catch {
      return undefined
    }
  }, [threadId, messageId])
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

function HandedFileChip({ file, state, onOpen, refresh }: {
  file: HandedFile
  state: HandedFileState | undefined
  onOpen(): void
  refresh(): Promise<Map<string, HandedFileState> | undefined>
}) {
  const { bind, menu } = useFileLinkMenu(file.path)
  const mark = state && state !== 'ready' ? MARKS[state] : undefined
  return (
    <div>
      {/* The menu opens from the chip's button, which covers the chip, so focus goes back to it when the menu closes. */}
      <FileAttachment
        openButtonProps={bind}
        id={file.id}
        filename={file.name}
        size={file.size}
        isImage={file.type === 'image'}
        title={file.caption ? `${file.caption}\n${file.path}` : file.path}
        {...(mark ? { status: mark } : {})}
        onOpen={() => {
          if (state !== 'gone') return onOpen()
          // It may be back (a worktree restored, a file written again): looked at again before saying it is gone.
          void refresh().then((now) => {
            if (now && now.get(file.id) !== 'gone') onOpen()
            else showToast({ key: 'handed-file-gone', tone: 'error', message: `${file.name} is no longer there.` })
          })
        }}
      />
      {menu}
    </div>
  )
}

/** The picture files a reply's words already show: attached too, they stay chips instead of showing twice. */
function picturesIn(words: string | undefined): ReadonlySet<string> {
  const paths = markdownImages(words ?? '').map(({ src }) => localImagePath(src))
  return new Set(paths.filter((path) => path !== null).map((path) => botFileKey({ path })))
}

/** `words`: the reply's own text. */
export function HandedFileChips({ files, messageId, words }: { files: unknown; messageId?: string; words?: string }) {
  const transcriptThreadId = useContext(TranscriptThread)
  const threadId = useAppStore((state) => transcriptThreadId ?? state.activeThreadId)
  // A thread of another computer: its files are read from there, and open read-only here.
  const remote = useAppStore((state) => Boolean(threadId && (isQualifiedId(threadId) || state.threads.find((thread) => thread.id === threadId)?.node)))
  const [states, refresh] = useHandedFileStates(threadId, messageId)
  const inWords = useMemo(() => picturesIn(words), [words])
  const shown = handedFilesOf(files)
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
    <div className="handed-files" role="list" aria-label={shown.length === 1 ? 'Attached file' : 'Attached files'}>
      {shown.map((file) => {
        const state = states.get(file.id)
        const kind = handedPreviewKind(file)
        const previews = kind && state !== 'gone' && state !== 'unavailable' && !inWords.has(botFileKey(file))
        // Beside a preview the mark below says it changed, so its chip doesn't say it again.
        const chip = <HandedFileChip file={file} state={previews ? undefined : state} onOpen={() => open(file)} refresh={refresh} />
        return (
          <div key={file.id} role="listitem">
            {previews ? <HandedFilePreview file={file} kind={kind} remote={remote} threadId={threadId} messageId={messageId} onOpen={() => open(file)} chip={chip} /> : chip}
            {previews && state === 'changed' && <span className="composer-attachment-status handed-file-mark" data-tone={MARKS.changed.tone} title={MARKS.changed.title}>{MARKS.changed.label}</span>}
          </div>
        )
      })}
    </div>
  )
}
