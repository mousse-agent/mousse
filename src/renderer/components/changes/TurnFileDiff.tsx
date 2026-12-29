import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { File } from '@pierre/diffs/react'
import type { DocumentTab } from '../../../shared/types'
import type { ReviewFileResult, ReviewFileSide } from '../../../shared/review'
import type { TurnFileResult } from '../../../shared/turnFiles'
import { outdatedComputerName } from '../../../shared/bridge/computerErrors'
import { isQualifiedId } from '../../../shared/threadRef'
import { FileCode, RefreshCw } from '../../lib/icons'
import { diffSurfaceStyle, diffUnsafeCSS, useDiffThemeType } from '../../lib/diffTheme'
import { useAppStore } from '../../stores/appStore'
import { openFileInPanel } from '../../utils/chatLinks'
import { scopeKey } from '../review/reviewComments'
import { placeholderFor } from '../review/reviewModel'
import { DelayedLoader } from '../ui/DelayedLoader'
import { ChangesDiff, type HunkActions, type LineRange } from './ChangesDiff'
import { NO_LIGATURES } from './fileDiff'
import { takeTurnFile, useTurnFileHandoffs } from './turnFileHandoff'
import './changes.css'

type TurnFileTab = DocumentTab & { turnFile: NonNullable<DocumentTab['turnFile']> }

const WORKTREE = { kind: 'worktree' } as const
const REVIEW_SCOPE = scopeKey(WORKTREE)
/** Read-only: no Include, no Revert. */
const NO_ACTIONS: HunkActions = {
  canRevert: false,
  revertOff: null,
  canInclude: false,
  includeOff: null,
  includedOf: () => null,
  onRevert: () => undefined,
  onInclude: () => undefined
}

type Shown = { kind: 'diff'; version: ReviewFileResult } | { kind: 'file'; file: ReviewFileSide }
type View = { state: 'loading' } | { state: 'shown'; shown: Shown; read: number } | { state: 'failed'; message: string; retry: boolean }

/**
 * Where the file stands now. A plain file's content is asked for only once the file is known to have no diff, so a
 * computer too old to send content still shows a diff.
 */
async function readTurnFile(threadId: string, path: string): Promise<TurnFileResult> {
  const found = await window.mousse.review.turnFile({ threadId, path })
  if (found.kind !== 'plain' || found.file !== undefined) return found
  return await window.mousse.review.turnFile({ threadId, path, read: 'file' })
}

function failed(error: unknown): View {
  const computer = outdatedComputerName(error)
  return computer
    ? { state: 'failed', message: `Update Mousse on ${computer} to open this file`, retry: false }
    : { state: 'failed', message: 'Couldn’t load this file', retry: true }
}

/** The file's current content, read-only; a binary, too large or empty file says so. */
function FileContent({ name, file }: { name: string; file: ReviewFileSide }) {
  const themeType = useDiffThemeType()
  const options = useMemo(
    () => ({
      theme: { dark: 'github-dark', light: 'github-light' } as const,
      themeType,
      unsafeCSS: diffUnsafeCSS(themeType) + NO_LIGATURES,
      disableFileHeader: true,
      overflow: 'scroll' as const
    }),
    [themeType]
  )
  const style = useMemo(() => diffSurfaceStyle(themeType), [themeType])
  if (!file || !('content' in file)) return <p className="changes-card-note" role="status">{placeholderFor(file, 'modified')}</p>
  if (!file.content) return <p className="changes-card-note" role="status">Empty file</p>
  return (
    <div className="turn-file-content">
      <File key={themeType} file={{ name, contents: file.content }} options={options} style={style} />
    </div>
  )
}

/**
 * A file a thread's agent wrote that the Changes tab does not list, in the Documents tab, read-only: its uncommitted
 * change against the last commit of its own repository (the Changes tab's diff, without Include or Revert), or, when
 * Git has no change to show, the file as it is now. The latter is how a file outside the folder of a thread on another
 * computer is seen from here.
 */
export function TurnFileDiff({ tab, tabs }: { tab: TurnFileTab; tabs: ReactNode }) {
  const { threadId, profileId, path } = tab.turnFile
  const available = useAppStore((s) => s.profileId) === profileId
  const [reload, setReload] = useState(0)
  const [view, setView] = useState<View>({ state: 'loading' })
  const [focusedHunk, setFocusedHunk] = useState<number | null>(null)
  const selectionRef = useRef<LineRange | null>(null)
  const target = useMemo(() => ({ threadId, scope: WORKTREE }), [threadId])
  // A click on the file in a summary hands over what it read, also while this tab is already open.
  const handoffs = useTurnFileHandoffs(threadId, path)
  const reads = useRef(0)

  useEffect(() => {
    if (!available) return undefined
    let current = true
    const show = (result: TurnFileResult) => {
      if (!current) return
      if (result.kind === 'missing') setView({ state: 'failed', message: 'This file no longer exists', retry: false })
      else setView({ state: 'shown', shown: result.kind === 'diff' ? { kind: 'diff', version: result.version } : { kind: 'file', file: result.file ?? null }, read: ++reads.current })
    }
    // The click that opened (or reopened) the tab already read it; Reload reads again.
    const handed = takeTurnFile(threadId, path)
    if (handed) show(handed)
    else void readTurnFile(threadId, path).then(show, (error: unknown) => { if (current) setView(failed(error)) })
    return () => {
      current = false
    }
  }, [available, threadId, path, reload, handoffs])

  const shown = view.state === 'shown' ? view.shown : null
  const diff = shown?.kind === 'diff' ? shown.version : null
  const readDiff = useCallback(async (): Promise<ReviewFileResult> => {
    if (!diff) throw new Error('This file has no uncommitted change')
    return diff
  }, [diff])
  // The Files tab of another computer reads only inside the thread's folder, and this content was read from outside it.
  const opensInFiles = !(shown?.kind === 'file' && isQualifiedId(threadId))
  const name = path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path

  return (
    <div className="document-panel">
      <div className="document-toolbar">
        {tabs}
        <button type="button" className="document-copy" aria-label="Reload" title="Reload" disabled={!available} onClick={() => setReload((value) => value + 1)}>
          <RefreshCw size={14} aria-hidden="true" />
        </button>
        {opensInFiles && (
          <button type="button" className="document-copy" aria-label="Open file" title="Open file" disabled={!available} onClick={() => openFileInPanel({ path, threadId: tab.ownerThreadId ?? threadId })}>
            <FileCode size={14} aria-hidden="true" />
          </button>
        )}
      </div>
      <div className="turn-file-diff-head">
        <span className="turn-file-diff-path" title={path}>{path}</span>
        {shown && (
          <span className="turn-file-diff-note">
            {shown.kind === 'diff' ? 'Uncommitted change, compared with its repository’s last commit' : 'No uncommitted change'}
          </span>
        )}
      </div>
      <div className="document-preview turn-file-diff-body scrollbar-ultra-thin">
        {!available ? (
          <p className="changes-card-note" role="status">Open this file from its thread.</p>
        ) : view.state === 'loading' ? (
          <div className="changes-card-note"><DelayedLoader size="small" label="Loading file" /></div>
        ) : view.state === 'failed' ? (
          <p className="changes-card-note" role="status">
            {view.message}
            {view.retry && <button type="button" className="changes-link" onClick={() => setReload((value) => value + 1)}>Retry</button>}
          </p>
        ) : view.shown.kind === 'file' ? (
          <FileContent name={name} file={view.shown.file} />
        ) : (
          <ChangesDiff
            target={target}
            path={path}
            version={view.read}
            ignoreWhitespace={false}
            split={false}
            scopeLabel="Uncommitted"
            reviewScope={REVIEW_SCOPE}
            focusedHunk={focusedHunk}
            onFocusHunk={setFocusedHunk}
            onHunks={() => undefined}
            onContent={() => undefined}
            commentRequest={0}
            selectionRef={selectionRef}
            actions={NO_ACTIONS}
            read={readDiff}
          />
        )}
      </div>
    </div>
  )
}
