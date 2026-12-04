import { useCallback, useContext, useEffect, useState } from 'react'
import { handedFilesOf, type HandedFile, type HandedFileState } from '../../../shared/handedFiles'
import { isQualifiedId } from '../../../shared/threadRef'
import { FileAttachment } from '../../chat/components/agent-elements/input/file-attachment'
import { TranscriptThread } from '../../chat/components/agent-elements/thread-images'
import { useAppStore } from '../../stores/appStore'
import { openFileInPanel } from '../../utils/chatLinks'
import { useFileLinkMenu } from '../FileLinkMenu'
import { showToast } from '../ui/Toast'
import { HandedFileViewer } from './HandedFileViewer'

/**
 * The files a turn's model handed the person (`files_attach`, docs/plans/handed-files.md), as chips under its reply. A
 * click opens the file in the thread's Files panel; for a thread of another computer it opens read-only here, read from
 * that computer by the reply and the file's id. A chip says when its file changed since it was handed, or is no longer
 * there (and then does not open). A right-click offers Show in folder and Copy path. Nothing here reads a path out of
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

/** What each file of a reply is now; read after the chips are drawn, never holding them up. */
function useHandedFileStates(threadId: string | null, messageId: string | undefined): [Map<string, HandedFileState>, () => void] {
  const [states, setStates] = useState<Map<string, HandedFileState>>(() => new Map())
  const [asked, setAsked] = useState(0)
  useEffect(() => {
    if (!threadId || !messageId) return
    let live = true
    readStates(threadId, messageId, asked > 0).then((read) => { if (live) setStates(read) }, () => undefined)
    return () => { live = false }
  }, [threadId, messageId, asked])
  return [states, useCallback(() => setAsked((count) => count + 1), [])]
}

const MARKS: Record<Exclude<HandedFileState, 'ready'>, { tone: 'info' | 'error'; label: string; title: string }> = {
  changed: { tone: 'info', label: 'Changed since', title: 'This file changed after it was handed over.' },
  gone: { tone: 'error', label: 'No longer there', title: 'This file was moved or deleted, or its worktree was removed.' }
}

function HandedFileChip({ file, state, onOpen }: { file: HandedFile; state: HandedFileState | undefined; onOpen(): void }) {
  const { bind, menu } = useFileLinkMenu(file.path)
  const mark = state && state !== 'ready' ? MARKS[state] : undefined
  return (
    <div role="listitem">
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
          if (state === 'gone') showToast({ key: 'handed-file-gone', tone: 'error', message: `${file.name} is no longer there.` })
          else onOpen()
        }}
      />
      {menu}
    </div>
  )
}

export function HandedFileChips({ files, messageId }: { files: unknown; messageId?: string }) {
  const transcriptThreadId = useContext(TranscriptThread)
  const threadId = useAppStore((state) => transcriptThreadId ?? state.activeThreadId)
  // A thread of another computer: its files are read from there, and open read-only here.
  const remote = useAppStore((state) => Boolean(threadId && (isQualifiedId(threadId) || state.threads.find((thread) => thread.id === threadId)?.node)))
  const [states, recheck] = useHandedFileStates(threadId, messageId)
  const [viewing, setViewing] = useState<HandedFile | null>(null)
  const shown = handedFilesOf(files)
  if (!shown.length) return null
  const open = (file: HandedFile) => {
    if (remote && threadId && messageId) setViewing(file)
    else openFileInPanel({ path: file.path, ...(threadId ? { threadId } : {}) })
  }
  return (
    <>
      <div className="flex flex-wrap gap-2" role="list" aria-label={shown.length === 1 ? 'Attached file' : 'Attached files'}>
        {shown.map((file) => <HandedFileChip key={file.id} file={file} state={states.get(file.id)} onOpen={() => open(file)} />)}
      </div>
      {viewing && threadId && messageId && (
        <HandedFileViewer threadId={threadId} messageId={messageId} file={viewing} onClose={() => { setViewing(null); recheck() }} />
      )}
    </>
  )
}
