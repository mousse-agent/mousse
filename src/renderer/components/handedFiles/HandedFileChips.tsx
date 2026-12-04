import { useContext } from 'react'
import { handedFilesOf, type HandedFile } from '../../../shared/handedFiles'
import { FileAttachment } from '../../chat/components/agent-elements/input/file-attachment'
import { TranscriptThread } from '../../chat/components/agent-elements/thread-images'
import { useAppStore } from '../../stores/appStore'
import { openFileInPanel } from '../../utils/chatLinks'
import { useFileLinkMenu } from '../FileLinkMenu'

/**
 * The files a turn's model handed the person (`files_attach`, docs/plans/handed-files.md), as chips under its reply. A
 * click opens the file in the thread's Files panel; a right-click offers Show in folder and Copy path. Nothing here reads
 * a path out of the reply's words.
 */

export function isHandedFilesPart(value: unknown): value is { type: 'data-handed-files'; data: HandedFile[] } {
  return typeof value === 'object' && value !== null && (value as { type?: unknown }).type === 'data-handed-files'
}

function HandedFileChip({ file, threadId }: { file: HandedFile; threadId: string | null }) {
  const { bind, menu } = useFileLinkMenu(file.path)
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
        onOpen={() => openFileInPanel({ path: file.path, ...(threadId ? { threadId } : {}) })}
      />
      {menu}
    </div>
  )
}

export function HandedFileChips({ files }: { files: unknown }) {
  const transcriptThreadId = useContext(TranscriptThread)
  const threadId = useAppStore((state) => transcriptThreadId ?? state.activeThreadId)
  const shown = handedFilesOf(files)
  if (!shown.length) return null
  return (
    <div className="flex flex-wrap gap-2" role="list" aria-label={shown.length === 1 ? 'Attached file' : 'Attached files'}>
      {shown.map((file) => <HandedFileChip key={file.id} file={file} threadId={threadId} />)}
    </div>
  )
}
