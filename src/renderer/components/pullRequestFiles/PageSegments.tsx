import type { KeyboardEvent } from 'react'
import { countText } from '../pullRequestHeaderLogic'

export type PageSegment = 'overview' | 'files' | 'commits' | 'guide'

/** Overview, Files, Commits and Guide of a pull request, with how many. Left and Right move between them, as in the sidebar. */
export function PageSegments({ value, files, commits, onSelect }: { value: PageSegment; files: number; commits: number | null; onSelect: (segment: PageSegment) => void }) {
  const segments: ReadonlyArray<readonly [PageSegment, string, number | null]> = [['overview', 'Overview', null], ['files', 'Files', files], ['commits', 'Commits', commits], ['guide', 'Guide', null]]
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    if (step === 0) return
    event.preventDefault()
    const next = (segments.findIndex(([id]) => id === value) + step + segments.length) % segments.length
    const panel = event.currentTarget.closest('.pr-panel')
    onSelect(segments[next][0])
    // Files folds the header, which draws these anew.
    requestAnimationFrame(() => panel?.querySelector<HTMLButtonElement>(`.pr-segment[data-segment="${segments[next][0]}"]`)?.focus())
  }
  return (
    <div className="pr-segments" role="tablist" aria-label="Pull request" onKeyDown={onKeyDown}>
      {segments.map(([id, label, count]) => (
        <button key={id} type="button" role="tab" className="pr-segment" data-segment={id} aria-selected={value === id} tabIndex={value === id ? 0 : -1} onClick={() => onSelect(id)}>
          {label}
          {count !== null && <span className="pr-segment-count">{countText(count)}</span>}
        </button>
      ))}
    </div>
  )
}
