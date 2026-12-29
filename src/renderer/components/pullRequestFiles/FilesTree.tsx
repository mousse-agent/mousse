import { useLayoutEffect, useMemo, useRef, type ReactNode } from 'react'
import type { PullRequestFile } from '../../../shared/pullRequestFiles'
import { Check, ChevronDown, ChevronRight, Eye, EyeOff, FileText, MessageSquare, RefreshCw, Search, X } from '../../lib/icons'
import { useFixedRowWindow } from '../../lib/virtualRows'
import { plural, statusWord, type ViewedState } from '../changes/changesModel'
import { useKept, useKeptRef } from '../pullRequestPanelMemory'
import { treeRows } from './filesModel'

const ROW_HEIGHT = 28
const NONE: readonly string[] = []

interface FilesTreeProps {
  /** Unique for the list: folded folders and the scroll are remembered under it. */
  name: string
  files: readonly PullRequestFile[]
  open: string | null
  onOpen: (path: string) => void
  viewedOf: (file: PullRequestFile) => ViewedState
  commentsOf: (path: string) => number
  query: string
  onQuery: (query: string) => void
  viewed: string
  tests: { count: number; shown: boolean; onToggle: () => void }
  note: ReactNode
}

/** A file's added and removed lines. */
export function LineCounts({ file }: { file: Pick<PullRequestFile, 'additions' | 'deletions'> }) {
  return (
    <span className="changes-stat">
      {file.additions > 0 && <span className="turn-edits-add">+{file.additions}</span>}
      {file.deletions > 0 && <span className="turn-edits-del">−{file.deletions}</span>}
    </span>
  )
}

/** The changed files as a tree. Only the rows on screen are drawn, so thousands of files scroll as a few do. */
export function FilesTree({ name, files, open, onOpen, viewedOf, commentsOf, query, onQuery, viewed, tests, note }: FilesTreeProps) {
  const [closed, setClosed] = useKept<readonly string[]>(`folders:${name}`, NONE)
  const top = useKeptRef(`tree:${name}`, () => 0)
  // Every folder of a search's results is open.
  const rows = useMemo(() => treeRows(files, new Set(query.trim() ? NONE : closed)), [files, closed, query])
  const scroller = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const { start, end, sync } = useFixedRowWindow(scroller, list, rows.length, ROW_HEIGHT)
  const index = rows.findIndex((row) => row.kind === 'file' && row.file.path === open)

  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = top.current
    sync()
  }, [])
  // The open file is in sight, also when a key or a link opened it.
  useLayoutEffect(() => {
    const view = scroller.current
    if (!view || index < 0) return
    const at = index * ROW_HEIGHT
    if (at < view.scrollTop || at + ROW_HEIGHT > view.scrollTop + view.clientHeight) view.scrollTop = at - view.clientHeight / 2
    sync()
  }, [open])

  return (
    <nav className="pr-tree" aria-label="Changed files">
      <div className="pr-tree-search">
        <Search size={14} strokeWidth={1.8} aria-hidden="true" />
        <input value={query} placeholder="Find a file" aria-label="Find a file" spellCheck={false} onChange={(event) => onQuery(event.target.value)} />
        {query
          ? <button type="button" className="pr-head-add" title="Clear" aria-label="Clear" onClick={() => onQuery('')}><X size={13} strokeWidth={2} aria-hidden="true" /></button>
          : <span className="pr-tree-viewed">{viewed}</span>}
      </div>
      <div ref={scroller} className="pr-tree-scroll" onScroll={(event) => { top.current = event.currentTarget.scrollTop }}>
        <div ref={list} style={{ height: rows.length * ROW_HEIGHT, paddingTop: start * ROW_HEIGHT }}>
          {rows.slice(start, end).map((row) => {
            if (row.kind === 'folder') {
              const Chevron = row.open ? ChevronDown : ChevronRight
              return (
                <button key={row.path} type="button" className="pr-tree-row" data-kind="folder" aria-expanded={row.open} title={row.path} onClick={() => setClosed(row.open ? [...closed, row.path] : closed.filter((path) => path !== row.path))}>
                  <Chevron size={13} strokeWidth={2} aria-hidden="true" />
                  <span className="pr-tree-name"><bdi>{row.path.slice(0, -1)}</bdi></span>
                </button>
              )
            }
            const { file } = row
            const state = viewedOf(file)
            const comments = commentsOf(file.path)
            const word = statusWord(file.status)
            return (
              <button key={file.path} type="button" className="pr-tree-row" data-kind="file" data-in-folder={row.inFolder || undefined} data-path={file.path} data-viewed={state === 'viewed' || undefined} aria-current={file.path === open || undefined} title={[file.oldPath ? `${file.oldPath} → ${file.path}` : file.path, word].filter(Boolean).join(', ')} onClick={() => onOpen(file.path)}>
                <FileText size={14} strokeWidth={1.8} aria-hidden="true" />
                <span className="pr-tree-name" data-word={word ?? undefined}>{row.name}</span>
                {state !== 'viewed' && <LineCounts file={file} />}
                {comments > 0 && <span className="changes-comments" title={plural(comments, 'comment')}><MessageSquare size={12} strokeWidth={1.8} aria-hidden="true" />{comments}</span>}
                {state === 'viewed' && <Check size={13} strokeWidth={2} aria-label="Viewed" />}
                {state === 'changed' && <span className="pr-tree-changed" title="Changed since you viewed it" role="img" aria-label="Changed since you viewed it"><RefreshCw size={12} strokeWidth={2} aria-hidden="true" /></span>}
              </button>
            )
          })}
        </div>
        {rows.length === 0 && <p className="pr-tree-none">No matching files</p>}
      </div>
      {tests.count > 0 && (
        <button type="button" className="pr-tree-tests" aria-pressed={tests.shown} title={tests.shown ? 'Hide them' : 'Show them'} onClick={tests.onToggle}>
          {tests.shown ? <Eye size={14} strokeWidth={1.8} aria-hidden="true" /> : <EyeOff size={14} strokeWidth={1.8} aria-hidden="true" />}
          {plural(tests.count, 'test file')} {tests.shown ? 'shown' : 'hidden'}
        </button>
      )}
      {note && <p className="pr-tree-none">{note}</p>}
    </nav>
  )
}
