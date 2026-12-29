import { useRef, useState, type ReactNode } from 'react'
import type { RepositoryIdentity } from '../../../shared/pullRequests'
import { Check, Search, Sliders, Tag } from '../../lib/icons'
import { labelStyle, useChoices } from '../PullRequestPickers'
import { CardPopover } from '../sideCard/CardPopover'
import { Spinner } from '../ui/Spinner'
import { filterText, type ListView } from './repositoryListLogic'

function Choice<T extends string | boolean | null>({ label, value, options, onChoose }: { label: string; value: T; options: ReadonlyArray<readonly [T, string]>; onChoose: (value: T) => void }) {
  return (
    <div className="repo-filter-choice" role="radiogroup" aria-label={label}>
      <span className="repo-filter-name" aria-hidden="true">{label}</span>
      {options.map(([option, name]) => (
        <button key={name} type="button" role="radio" className="repo-filter-option" aria-checked={option === value} onClick={() => onChoose(option)}>{name}</button>
      ))}
    </div>
  )
}

function Labels({ repository, value, onChoose }: { repository: RepositoryIdentity; value: string | null; onChoose: (label: string | null) => void }) {
  const [query, setQuery] = useState('')
  // The labels are the repository's; the number only completes its address.
  const { choices, error } = useChoices({ ...repository, number: 1 }, 'labels')
  const labels = (choices?.labels ?? []).filter(({ name }) => name.toLowerCase().includes(query.trim().toLowerCase()))
  let list: ReactNode = labels.map((label) => (
    <button key={label.name} type="button" role="option" className="side-card-git-option pr-picker-option" aria-selected={label.name === value} title={label.description || undefined} onClick={() => onChoose(label.name === value ? null : label.name)}>
      <span className="pr-picker-tick" aria-hidden="true">{label.name === value && <Check size={13} strokeWidth={2} />}</span>
      <Tag className="pr-label-tag" size={14} strokeWidth={1.8} style={labelStyle(label)} aria-hidden="true" />
      <span className="pr-picker-name">{label.name}</span>
    </button>
  ))
  if (!choices) list = <p className="side-card-git-empty">{error ? `Couldn’t read the labels: ${error}` : <><Spinner size={12} /> Reading the labels…</>}</p>
  else if (labels.length === 0) list = <p className="side-card-git-empty">Nothing found</p>
  return (
    <>
      <label className="side-card-git-search repo-filter-search">
        <Search size={13} aria-hidden="true" />
        <input type="text" value={query} placeholder="Find a label" aria-label="Find a label" onChange={(event) => setQuery(event.target.value)} />
      </label>
      <div className="side-card-git-list pr-picker-list scrollbar-ultra-thin" role="listbox" aria-label="Label">{list}</div>
    </>
  )
}

/** The filter's button, and under it what the list can be narrowed to. */
export function ListFilter({ view, repository, onChange }: { view: ListView; repository: RepositoryIdentity | null; onChange: (view: ListView) => void }) {
  const [open, setOpen] = useState(false)
  const anchorRef = useRef<HTMLButtonElement>(null)
  const states: ReadonlyArray<readonly [ListView['state'], string]> = [[null, 'Any'], ['open', 'Open'], ...(view.kind === 'pulls' ? [['merged', 'Merged'] as const] : []), ['closed', 'Closed']]
  return (
    <>
      <button ref={anchorRef} type="button" className="pr-panel-icon-btn repo-filter-button" data-on={filterText(view) !== null || undefined} title="Filter" aria-label="Filter" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Sliders size={16} strokeWidth={1.8} aria-hidden="true" />
      </button>
      <CardPopover open={open} anchorRef={anchorRef} placement="below-end" label="Filter" className="repo-filter" onClose={() => setOpen(false)}>
        <Choice label="State" value={view.state} options={states} onChoose={(state) => onChange({ ...view, state })} />
        <Choice label="Author" value={view.mine} options={[[false, 'Anyone'], [true, 'Me']]} onChoose={(mine) => onChange({ ...view, mine })} />
        {repository && <Labels repository={repository} value={view.label} onChoose={(label) => onChange({ ...view, label })} />}
      </CardPopover>
    </>
  )
}
