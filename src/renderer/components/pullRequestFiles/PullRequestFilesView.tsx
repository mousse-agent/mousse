import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Virtualizer } from '@pierre/diffs/react'
import type { PullRequestTarget } from '../../../shared/pullRequestChanges'
import { PULL_REQUEST_MAX_FILES, isPicturePath, type PullRequestFile } from '../../../shared/pullRequestFiles'
import { Check, ChevronDown, Columns2, GitCommitHorizontal, MoreHorizontal, WrapText } from '../../lib/icons'
import { DiffWorkers } from '../../lib/diffWorkers'
import { useWidth } from '../../lib/usageCharts'
import { useAppStore } from '../../stores/appStore'
import { useChangesStore } from '../../stores/changesStore'
import { pageDraft } from '../../stores/pullRequestDrafts'
import { readPullRequestFile, readPullRequestFiles, usePullRequestCommits, usePullRequestFiles, usePullRequestFilesView } from '../../stores/pullRequestFilesStore'
import { FileJump } from '../changes/FileJump'
import { KeyHelp } from '../changes/KeyHelp'
import { MenuButton } from '../changes/MenuButton'
import { changesKeyAction, isTextInput, KEY_HELP, nextUnviewed, SPLIT_MIN_WIDTH, statusWord, stepHunk, viewedState, type HunkRange } from '../changes/changesModel'
import { threadHolds, type ActivityFile, type ActivityThread } from '../pullRequestActivityLogic'
import { countText } from '../pullRequestHeaderLogic'
import { relativeTime } from '../pullRequestPanelLogic'
import { JumpContext, useKept, useKeptRef } from '../pullRequestPanelMemory'
import { useRemarkTools } from '../PullRequestRemarks'
import { DelayedLoader } from '../ui/DelayedLoader'
import { Select } from '../ui/Select'
import { FilesTree, LineCounts } from './FilesTree'
import { FOLDED_LINES, TREE_MIN_WIDTH, fileName, folderOf, inTreeOrder, listedFiles, pullRequestViewedKey, threadPlace, type LinePlace } from './filesModel'
import { threadsOfCommit } from './lineComments'
import { PullRequestFileDiff, type FilePosition, type LineKeys } from './PullRequestFileDiff'
import { fileOfPlace, type PullRequestPlace } from './pullRequestPlace'

const ALL = 'all'
const EARLIER = 'earlier'
const NO_FILES: readonly PullRequestFile[] = []
const NO_THREADS: readonly ActivityThread[] = []
/** The Changes tab's keys that mean something here, and those only this view has. */
const KEYS: typeof KEY_HELP = [['← / →', 'Previous or next file'], ['V', 'Mark viewed, or not'], ...KEY_HELP.filter(([key]) => ['N', 'P', 'J / K', 'F'].includes(key))]
const LINE_KEYS: typeof KEY_HELP = [['C', 'Comment on the line'], ['↑ / ↓', 'Choose a line, with Shift several']]
/** How long a file is looked at before the next one is read too. */
const READ_AHEAD_MS = 400

interface PullRequestFilesViewProps {
  target: PullRequestTarget
  /** The pull request's newest commit, as its page was read. */
  headSha: string
  /** Its line comments by file. */
  remarks: readonly ActivityFile[]
  now: number
  /** Where a link leads in it. */
  place: Extract<PullRequestPlace, { view: 'files' }> | null
  onPlaceTaken: () => void
  /** A comment a link leads to is on none of the files. */
  onNotHere: (comment: string) => void
  onShowCommits: () => void
  /** Under the file. */
  footer: ReactNode
}

/**
 * What a pull request changes, one file at a time beside the tree of its files, as a whole or one commit at a time. Marks
 * of viewed files stay in Mousse. A narrow panel has a menu of the files in the tree's place.
 */
export function PullRequestFilesView({ target, headSha, remarks, now, place, onPlaceTaken, onNotHere, onShowCommits, footer }: PullRequestFilesViewProps) {
  const [commit, setCommit] = useKept<string | null>('files:commit', null)
  const [opened, setOpened] = useKept<Readonly<Record<string, string>>>('files:open', {})
  const [query, setQuery] = useKept('files:query', '')
  const [unfolded, setUnfolded] = useKept<readonly string[]>('files:unfolded', [])
  const { draft, actions } = useRemarkTools()
  const lineKeys = useRef<LineKeys>(null)
  const positions = useKeptRef('files:positions', () => new Map<string, FilePosition>())
  const { split, wrap, showTests } = usePullRequestFilesView()
  const ignoreWhitespace = useAppStore((state) => state.reviewIgnoreWhitespace)
  const setIgnoreWhitespace = useAppStore((state) => state.setReviewIgnoreWhitespace)
  const marks = useChangesStore((state) => state.viewed)

  const read = usePullRequestFiles(target, commit, headSha)
  const list = read?.value ?? null
  const files = list?.files ?? NO_FILES
  const commits = usePullRequestCommits(target, headSha, list !== null)?.value ?? null

  const [goTo, setGoTo] = useState<{ path: string; line: LinePlace } | null>(null)
  /** The comment a link led to, while its file is open. */
  const [jump, setJump] = useState<{ id: string } | null>(null)
  const [hunks, setHunks] = useState<HunkRange[]>([])
  const [focusedHunk, setFocusedHunk] = useState<number | null>(null)
  const [jumpOpen, setJumpOpen] = useState(false)
  const [helpOpen, setHelpOpen] = useState(false)

  const root = useRef<HTMLDivElement>(null)
  const pane = useRef<HTMLDivElement>(null)
  const narrow = (useWidth(root) || TREE_MIN_WIDTH) < TREE_MIN_WIDTH
  const canSplit = (useWidth(pane) || SPLIT_MIN_WIDTH) >= SPLIT_MIN_WIDTH

  const scope = commit ?? ALL
  const keyOf = (path: string) => pullRequestViewedKey(target, commit, path)
  const viewedOf = (file: PullRequestFile) => viewedState(marks[keyOf(file.path)], file.version)
  const isViewed = (path: string) => { const file = byPath.get(path); return file !== undefined && viewedOf(file) === 'viewed' }
  const byPath = useMemo(() => new Map(files.map((file) => [file.path, file])), [files])
  const { shown, tests } = useMemo(() => listedFiles(files, { query, showTests, open: opened[scope] ?? null }), [files, query, showTests, opened, scope])
  const order = useMemo(() => inTreeOrder(shown).map((file) => file.path), [shown])
  // Where it was left, else the first file that is still to be read.
  const current = byPath.get(opened[scope] ?? '') ?? byPath.get(nextUnviewed(order, null, isViewed) ?? order[0] ?? '') ?? (query ? undefined : files[0])
  const next = current ? nextUnviewed(order, current.path, isViewed) : null
  const viewedCount = files.reduce((count, file) => count + (viewedOf(file) === 'viewed' ? 1 : 0), 0)
  const viewedText = `${countText(viewedCount)} of ${countText(files.length)} viewed`

  const remarksOf = useMemo(() => new Map((commit ? threadsOfCommit(remarks, commit) : remarks).map((group) => [group.path, group])), [remarks, commit])
  const threads = (current && remarksOf.get(current.path)?.threads) || NO_THREADS

  const open = (path: string, line: LinePlace | null = null) => {
    setFocusedHunk(null)
    setOpened({ ...opened, [scope]: path })
    setGoTo(line && { path, line })
    setJump(null)
    if (line) unfold(path)
  }
  const unfold = (path: string) => { if (!unfolded.includes(keyOf(path))) setUnfolded([...unfolded, keyOf(path)]) }
  const showCommit = (value: string | null) => {
    setFocusedHunk(null)
    setQuery('')
    setCommit(value)
  }
  const markViewed = (is: boolean) => {
    if (!current) return
    if (is) useChangesStore.getState().markViewed(keyOf(current.path), current.version)
    else useChangesStore.getState().clearViewed(keyOf(current.path))
  }
  const viewedAndNext = () => {
    markViewed(true)
    if (next) open(next)
  }

  // The first file it showed stays the open one while others are marked or hidden.
  useEffect(() => {
    if (current && !opened[scope]) setOpened({ ...opened, [scope]: current.path })
  }, [current?.path, scope])

  // A link that leads to one of the files, once they are read.
  useEffect(() => {
    if (!place) return
    if (place.commit !== commit) return showCommit(place.commit)
    if (!list) return
    let gone = false
    void (async () => {
      const thread = place.comment ? [...remarksOf.values()].flatMap((group) => group.threads).find((candidate) => threadHolds(candidate, place.comment!)) : undefined
      const unsent = place.comment ? pageDraft(draft).lines.find(({ id }) => id === place.comment) : undefined
      const file = thread || unsent ? byPath.get((thread ?? unsent)!.path) : place.file ? await fileOfPlace(list.files, place.file) : null
      if (gone) return
      const line = thread ? threadPlace(thread)
        : unsent ? unsent.lostIn ? null : { side: unsent.side === 'LEFT' ? 'deletions' as const : 'additions' as const, line: unsent.line }
          : place.file?.line ?? null
      if (file) open(file.path, line)
      if (file && place.comment && (thread || unsent)) {
        unfold(file.path)
        setJump({ id: place.comment })
      }
      onPlaceTaken()
      if (!file && place.comment && !unsent) onNotHere(place.comment)
    })()
    return () => { gone = true }
  }, [place, commit, list])

  // The next file is read while this one is, so it shows at once.
  useEffect(() => {
    const file = next ? byPath.get(next) : undefined
    if (!list || !file || file.additions + file.deletions > FOLDED_LINES || isPicturePath(file.path)) return
    const timer = setTimeout(() => void readPullRequestFile(target, { path: file.path, headSha: list.headSha, commit }).catch(() => undefined), READ_AHEAD_MS)
    return () => clearTimeout(timer)
  }, [list, next, current?.path])

  // Keys work anywhere in the panel, so also right after Files was chosen.
  const onKey = useRef<(event: KeyboardEvent) => void>(() => undefined)
  onKey.current = (event) => {
    if (event.defaultPrevented || jumpOpen || helpOpen) return
    const at = current ? order.indexOf(current.path) : -1
    if (!event.ctrlKey && !event.metaKey && !event.altKey && !isTextInput(event.target)) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (lineKeys.current?.step(event.key === 'ArrowDown' ? 1 : -1, event.shiftKey)) event.preventDefault()
        return
      }
      // On the page's own parts, Left and Right go through those.
      if ((event.key === 'ArrowRight' || event.key === 'ArrowLeft') && !event.shiftKey && !(event.target as Element).closest('[role="tablist"]')) {
        const beside = order[at + (event.key === 'ArrowRight' ? 1 : -1)]
        if (beside) open(beside)
        return event.preventDefault()
      }
      if (event.key.toLowerCase() === 'v' && !event.shiftKey) {
        markViewed(!viewed)
        return event.preventDefault()
      }
    }
    switch (changesKeyAction(event, isTextInput(event.target))) {
      case 'viewed-next': viewedAndNext(); break
      case 'previous': if (at > 0) open(order[at - 1]); break
      case 'next-hunk': setFocusedHunk(stepHunk(hunks.length, focusedHunk, 1)); break
      case 'previous-hunk': setFocusedHunk(stepHunk(hunks.length, focusedHunk, -1)); break
      case 'file-jump': setJumpOpen(true); break
      case 'help': setHelpOpen(true); break
      case 'comment': if (!lineKeys.current?.comment()) return; break
      case 'leave-selection': if (lineKeys.current?.clear()) break; if (focusedHunk === null) return; setFocusedHunk(null); break
      default: return
    }
    event.preventDefault()
  }
  useEffect(() => {
    const panel = root.current?.closest<HTMLElement>('.pr-panel')
    const listener = (event: KeyboardEvent) => onKey.current(event)
    panel?.addEventListener('keydown', listener)
    // The header folds as this opens, so the pressed "Files" is gone and the keys would reach nothing.
    if (document.activeElement === document.body) pane.current?.focus({ preventScroll: true })
    return () => panel?.removeEventListener('keydown', listener)
  }, [])

  const retryList = () => void readPullRequestFiles(target, commit, headSha, true)
  const shownCommit = commit ? commits?.commits.find((candidate) => candidate.sha === commit) : undefined
  const commitOptions = [
    { value: ALL, label: 'All commits' },
    ...(commit && !shownCommit ? [{ value: commit, label: commit.slice(0, 7) }] : []),
    ...(commits?.commits ?? []).map(({ sha, title, author, committedAt }) => ({ value: sha, label: title, textValue: `${title} ${sha}`, description: `${author}, ${relativeTime(committedAt, now)}` })),
    ...(commits?.before ? [{ value: EARLIER, label: 'Earlier commits…' }] : [])
  ]
  const word = current && statusWord(current.status)
  const viewed = current !== undefined && viewedOf(current) === 'viewed'
  /** It has lines to lay out. */
  const hasLines = current !== undefined && !current.binary && !isPicturePath(current.path)
  const folded = current !== undefined && current.additions + current.deletions > FOLDED_LINES && !unfolded.includes(keyOf(current.path))

  const path = current && (
    <>
      <span className="pr-file-path" title={current.oldPath ? `${current.oldPath} → ${current.path}` : current.path}>
        <span className="pr-file-folder">{folderOf(current.path)}</span><span className="pr-file-name">{fileName(current.path)}</span>
      </span>
      {word && <span className="changes-word" data-word={word} title={current.oldPath && `From ${current.oldPath}`}>{word}</span>}
      <LineCounts file={current} />
    </>
  )

  return (
    <div ref={root} className="pr-files" data-narrow={narrow || undefined}>
      {!narrow && list && files.length > 0 && (
        <FilesTree
          key={scope}
          name={scope}
          files={shown}
          open={current?.path ?? null}
          onOpen={open}
          viewedOf={viewedOf}
          commentsOf={(file) => remarksOf.get(file)?.commentCount ?? 0}
          query={query}
          onQuery={setQuery}
          viewed={viewedText}
          tests={{ count: tests, shown: showTests, onToggle: () => usePullRequestFilesView.setState({ showTests: !showTests }) }}
          note={read?.error
            ? <span title={read.error}>Couldn't read the newest files <button type="button" className="changes-link" onClick={retryList}>Retry</button></span>
            : list.truncated ? `Only the first ${countText(PULL_REQUEST_MAX_FILES)} files are listed` : null}
        />
      )}
      <div ref={pane} className="pr-file" tabIndex={-1}>
        <div className="pr-file-head">
          {narrow && current
            ? <button type="button" className="pr-file-jump" title="Jump to a file (F), previous or next (← →)" onClick={() => setJumpOpen(true)}>{path}<ChevronDown size={13} strokeWidth={2} aria-hidden="true" /></button>
            : path}
          <span className="pr-file-tools">
            {narrow && files.length > 0 && <span className="pr-tree-viewed" title={viewedText}>{viewedCount}/{files.length}</span>}
            <Select
              variant="menu"
              align="end"
              className="pr-file-commits"
              ariaLabel="Commits shown"
              title={shownCommit?.title ?? (commit ? commit.slice(0, 7) : 'All commits')}
              value={commit ?? ALL}
              options={commitOptions}
              filterAfter={12}
              renderValue={(option) => <><GitCommitHorizontal size={14} strokeWidth={1.8} aria-hidden="true" />{narrow ? commit && <code>{commit.slice(0, 7)}</code> : <span>{option?.label ?? 'All commits'}</span>}</>}
              onChange={(value) => (value === EARLIER ? onShowCommits() : showCommit(value === ALL ? null : value))}
            />
            {canSplit && hasLines && (
              <button type="button" className="pr-panel-icon-btn" aria-pressed={split} title="Split" aria-label="Split" onClick={() => usePullRequestFilesView.setState({ split: !split })}>
                <Columns2 size={15} strokeWidth={1.8} aria-hidden="true" />
              </button>
            )}
            {!narrow && hasLines && (
              <button type="button" className="pr-panel-icon-btn" aria-pressed={wrap} title="Wrap long lines" aria-label="Wrap long lines" onClick={() => usePullRequestFilesView.setState({ wrap: !wrap })}>
                <WrapText size={15} strokeWidth={1.8} aria-hidden="true" />
              </button>
            )}
            <MenuButton
              label="Diff options"
              className="pr-panel-icon-btn"
              items={[
                ...(narrow && hasLines ? [{ label: 'Wrap long lines', checked: wrap, onSelect: () => usePullRequestFilesView.setState({ wrap: !wrap }) }] : []),
                ...(hasLines ? [{ label: 'Ignore whitespace', checked: ignoreWhitespace, onSelect: () => setIgnoreWhitespace(!ignoreWhitespace) }] : []),
                { label: 'Keyboard shortcuts', hint: '?', onSelect: () => setHelpOpen(true) }
              ]}
            >
              <MoreHorizontal size={15} strokeWidth={1.8} aria-hidden="true" />
            </MenuButton>
            {current && (
              <button
                type="button"
                className="pr-file-viewed"
                aria-pressed={viewed}
                title={viewed ? 'Not viewed yet (V)' : next ? 'Viewed, open the next (N). Only viewed (V)' : 'Viewed (V)'}
                aria-label={viewed ? 'Viewed' : 'Mark viewed'}
                onClick={() => (viewed ? markViewed(false) : viewedAndNext())}
              >
                {(viewed || narrow) && <Check size={14} strokeWidth={2} aria-hidden="true" />}
                {!narrow && (viewed ? 'Viewed' : 'Mark viewed')}
              </button>
            )}
          </span>
        </div>
        <DiffWorkers>{!list ? (
          read?.error
            ? <p className="changes-card-note" role="alert" title={read.error}>Couldn't load the files <button type="button" className="changes-link" onClick={retryList}>Retry</button></p>
            : <div className="pr-panel-notice"><DelayedLoader label="Loading the files" /></div>
        ) : !current ? (
          <p className="changes-card-note">{files.length === 0 ? 'No files changed' : 'No matching files'}</p>
        ) : folded ? (
          <p className="changes-card-note">
            {countText(current.additions + current.deletions)} changed lines
            <button type="button" className="changes-link" onClick={() => unfold(current.path)}>Show</button>
          </p>
        ) : (
          <JumpContext.Provider value={jump}><Virtualizer key={`${scope}\0${current.path}`} className="pr-file-scroll">
            <PullRequestFileDiff
              file={current}
              ofCommit={commit !== null}
              read={async () => ({ ...await readPullRequestFile(target, { path: current.path, headSha: list.headSha, commit }), parts: current.parts, head: list.headSha })}
              version={`${list.headSha} ${current.version}`}
              onRetry={retryList}
              split={split && canSplit}
              wrap={wrap}
              ignoreWhitespace={ignoreWhitespace}
              threads={threads}
              now={now}
              focusedHunk={focusedHunk}
              onHunks={setHunks}
              goTo={goTo?.path === current.path ? goTo.line : null}
              onWent={() => setGoTo(null)}
              position={positions.current.get(keyOf(current.path)) ?? null}
              onPosition={(position) => positions.current.set(keyOf(current.path), position)}
              keys={lineKeys}
            />
          </Virtualizer></JumpContext.Provider>
        )}</DiffWorkers>
        {footer}
      </div>
      <FileJump
        open={jumpOpen}
        rows={jumpOpen ? inTreeOrder(files).map((file) => ({ path: file.path, additions: file.additions, deletions: file.deletions, viewed: viewedOf(file) === 'viewed', comments: remarksOf.get(file.path)?.commentCount ?? 0, included: null })) : []}
        showIncluded={false}
        onPick={(picked) => open(picked)}
        onClose={() => setJumpOpen(false)}
      />
      <KeyHelp open={helpOpen} keys={actions && !commit ? [...KEYS, ...LINE_KEYS] : KEYS} onClose={() => setHelpOpen(false)} />
    </div>
  )
}
