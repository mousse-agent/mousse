import { useContext, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { IssueDetail, IssueLabel } from '../../shared/issues'
import type { PullRequestChange, PullRequestChoiceKind, PullRequestChoices, PullRequestTarget } from '../../shared/pullRequestChanges'
import type { PullRequestDetail } from '../../shared/pullRequests'
import { ipcErrorLine } from '../lib/errorText'
import { Check, Clock, Plus, Search, Tag, X } from '../lib/icons'
import { PeopleHostContext, photoEnded, photoLoaded, photoOf, rememberPhotos } from './peoplePhotos'
import { reviewersOf, sameName, type Reviewer } from './pullRequestHeaderLogic'
import { CardPopover } from './sideCard/CardPopover'
import { branchSearchAria } from './sideCard/gitSectionLogic'
import { Spinner } from './ui/Spinner'

/** What the page's controls change it with; null where it can only be read. */
export interface PageActions {
  target: PullRequestTarget
  /**
   * Shows a change at once and sends it; resolves with why the host refused it, else null. The page says why too, unless
   * `onRefused`, given the reason and its code, says it was said where the change was made.
   */
  change: (change: PullRequestChange, labels?: readonly IssueLabel[], onRefused?: (reason: string, code: string | null) => boolean) => Promise<string | null>
}

type Page = PullRequestDetail | IssueDetail

const HUES = 5

/** Over the letter once it has loaded; the letter stays where it can't be. */
function Photo({ address }: { address: string }) {
  const [state, setState] = useState<'loading' | 'loaded' | 'failed'>(() => (photoLoaded(address) ? 'loaded' : 'loading'))
  if (state === 'failed') return null
  const end = (how: 'loaded' | 'failed') => () => {
    photoEnded(address, how)
    setState(how)
  }
  return <img className="pr-person-photo" src={address} alt="" data-loading={state === 'loading' || undefined} draggable={false} loading="lazy" decoding="async" referrerPolicy="no-referrer" onLoad={end('loaded')} onError={end('failed')} />
}

/** A person as their photo, or as their initial in a colour of their own, with where their review stands. `photo` is its address, when it was read with `name`. */
export function PersonMark({ name, photo, mark = null, outdated = false }: { name: string; photo?: string | null; mark?: Reviewer['mark']; outdated?: boolean }) {
  const address = photoOf(useContext(PeopleHostContext), name, photo)
  let sum = 0
  for (const character of name.toLowerCase()) sum = (sum * 31 + character.charCodeAt(0)) % 997
  // A team is known by its own name, not its organization's.
  const initial = (name.split('/')[1] ?? name).slice(0, 1).toUpperCase()
  const Glyph = mark === 'approved' ? Check : mark === 'changes' ? X : Clock
  return (
    <span className={`pr-person chat-color-${sum % HUES}`} aria-hidden="true">
      {initial}
      {address && <Photo key={address} address={address} />}
      {mark && <span className="pr-person-mark" data-mark={mark} data-outdated={outdated || undefined}><Glyph size={8} strokeWidth={3} /></span>}
    </span>
  )
}

interface PickerItem {
  name: string
  selected: boolean
  lead: ReactNode
  title?: string
  /** Quiet words at the row's end. */
  note?: string
  choose: () => void
}

interface PickerGroup {
  title?: string
  items: PickerItem[]
}

/** What the last read of a repository's labels or people gave, so a picker opens with them and then reads them again. */
const remembered = new Map<string, PullRequestChoices>()

const choicesKey = (target: PullRequestTarget, what: PullRequestChoiceKind): string =>
  `${target.threadId ?? target.projectId ?? ''}\u0000${target.host}/${target.nameWithOwner}\u0000${what}`.toLowerCase()

/** The people a picker of the page read before; none until one was open. */
export function readPeople(target: PullRequestTarget): readonly string[] {
  return remembered.get(choicesKey(target, 'people'))?.people ?? []
}

/** What a picker of the repository offers, as it was read last and then as it is now. */
export function useChoices(target: PullRequestTarget, what: PullRequestChoiceKind): { choices: PullRequestChoices | null; error: string | null } {
  const key = choicesKey(target, what)
  const [read, setRead] = useState<{ choices: PullRequestChoices | null; error: string | null }>(() => ({ choices: remembered.get(key) ?? null, error: null }))
  useEffect(() => {
    let shown = true
    window.mousse.pullRequests.choices(target, what).then(
      (choices) => {
        remembered.set(key, choices)
        rememberPhotos(target.host, choices.photos)
        if (shown) setRead({ choices, error: null })
      },
      (error: unknown) => { if (shown) setRead((before) => ({ ...before, error: ipcErrorLine(error) })) }
    )
    return () => { shown = false }
  }, [key])
  return read
}

/** The list under a picker's button: a search, rows to tick, and what went wrong at its foot. Ticking leaves it open. */
function Picker({ label, find, groups, state, error, onClose, anchorRef, what }: {
  label: string
  find: string
  groups: (query: string) => PickerGroup[]
  state: ReturnType<typeof useChoices>
  /** Why the last tick was put back. */
  error: string | null
  onClose: () => void
  anchorRef: React.RefObject<HTMLButtonElement | null>
  what: string
}) {
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const listId = useId()
  const { choices } = state
  const shown = groups(query.trim().toLowerCase()).filter((group) => group.items.length > 0)
  const items = shown.flatMap((group) => group.items)
  const locked = choices?.canChange === false
  const index = Math.min(active, items.length - 1)
  useEffect(() => {
    listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [index])
  const choose = (item: PickerItem | undefined) => { if (item && !locked) item.choose() }
  const foot = error ?? (state.error ? `Couldn’t read the ${what}: ${state.error}` : null)
  let row = -1
  return (
    <CardPopover open anchorRef={anchorRef} placement="below-start" label={label} className="pr-picker" initialFocusRef={searchRef} sizeKey={`${items.length}:${foot ?? ''}`} onClose={onClose}>
      <label className="side-card-git-search">
        <Search size={13} aria-hidden="true" />
        <input
          ref={searchRef}
          type="text"
          value={query}
          placeholder={find}
          aria-label={find}
          {...branchSearchAria(listId, index, items.length)}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => { setQuery(event.target.value); setActive(0) }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              if (items.length > 0) setActive((index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length)
            } else if (event.key === 'Enter') {
              event.preventDefault()
              choose(items[index])
            }
          }}
        />
      </label>
      <div ref={listRef} id={listId} className="side-card-git-list pr-picker-list scrollbar-ultra-thin" role="listbox" aria-multiselectable="true" aria-label={label}>
        {shown.map((group, at) => (
          <div key={group.title ?? at} role="group" aria-label={group.title} className="pr-picker-group">
            {group.title && <p className="pr-picker-title">{group.title}</p>}
            {group.items.map((item) => {
              const position = ++row
              return (
                <button
                  key={item.name}
                  id={`${listId}-${position}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={item.selected}
                  aria-disabled={locked || undefined}
                  className="side-card-git-option pr-picker-option"
                  data-active={position === index}
                  title={item.title}
                  onMouseMove={() => setActive(position)}
                  // The search keeps the focus, and with it the arrow keys.
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(item)}
                >
                  <span className="pr-picker-tick" aria-hidden="true">{item.selected && <Check size={13} strokeWidth={2} />}</span>
                  {item.lead}
                  <span className="pr-picker-name">{item.name}</span>
                  {item.note && <span className="pr-picker-note">{item.note}</span>}
                </button>
              )
            })}
          </div>
        ))}
        {items.length === 0 && (choices ? <p className="side-card-git-empty">Nothing found</p> : !state.error && <p className="side-card-git-empty"><Spinner size={12} /> Reading the {what}…</p>)}
      </div>
      {choices?.truncated && query && <p className="pr-picker-foot">Only the first {what} of the repository are listed.</p>}
      {locked && <p className="pr-picker-foot">Changing {label.toLowerCase()} needs triage access to this repository, which your GitHub account doesn’t have.</p>}
      {foot && <p className="pr-picker-foot pr-picker-error" role="alert">{foot}</p>}
    </CardPopover>
  )
}

/** The plus that opens a picker, with `children` of the picker while it is open. */
function PickerButton({ label, title, children }: { label: string; title: string; children: (close: () => void, anchorRef: React.RefObject<HTMLButtonElement | null>) => ReactNode }) {
  const [open, setOpen] = useState(false)
  const anchorRef = useRef<HTMLButtonElement>(null)
  return (
    <>
      <button ref={anchorRef} type="button" className="pr-head-add" title={title} aria-label={title} aria-haspopup="dialog" aria-expanded={open} data-picker={label} onClick={() => setOpen(!open)}>
        <Plus size={13} strokeWidth={2} aria-hidden="true" />
      </button>
      {open && children(() => setOpen(false), anchorRef)}
    </>
  )
}

/** Sends one tick and keeps why it was put back, until the next one. Once the picker is closed the page says it. */
function useTicks(actions: PageActions): { error: string | null; send: (change: PullRequestChange, labels?: readonly IssueLabel[]) => void } {
  const [error, setError] = useState<string | null>(null)
  const open = useRef(true)
  useEffect(() => {
    open.current = true
    return () => { open.current = false }
  }, [])
  return {
    error,
    send: (change, labels) => {
      setError(null)
      void actions.change(change, labels, (reason) => {
        if (open.current) setError(reason)
        return open.current
      })
    }
  }
}

const matching = (query: string) => ({ name }: { name: string }): boolean => name.toLowerCase().includes(query)

/** The ticked rows as they were when the picker opened, then the rest: a row stays where it is while it is ticked. */
function useOpenedWith(names: readonly string[]): (name: string) => boolean {
  const [first] = useState(names)
  return (name) => first.some((other) => sameName(other, name))
}

export function labelStyle(label: IssueLabel): CSSProperties | undefined {
  return label.color ? { '--label': `#${label.color}` } as CSSProperties : undefined
}

function LabelList({ page, actions, close, anchorRef }: { page: Page; actions: PageActions; close: () => void; anchorRef: React.RefObject<HTMLButtonElement | null> }) {
  const state = useChoices(actions.target, 'labels')
  const { error, send } = useTicks(actions)
  const onTop = useOpenedWith(page.labels.map(({ name }) => name))
  // A label of the page that the read left out is still one to take off.
  const labels = useMemo(() => {
    const read = state.choices?.labels ?? []
    return [...page.labels.filter(({ name }) => !read.some((label) => sameName(label.name, name))), ...read]
  }, [state.choices, page.labels])
  const groups = (query: string): PickerGroup[] => {
    const items = labels.filter(matching(query)).map((label): PickerItem => {
      const selected = page.labels.some(({ name }) => sameName(name, label.name))
      return {
        name: label.name,
        selected,
        lead: <Tag className="pr-label-tag" size={14} strokeWidth={1.8} style={labelStyle(label)} aria-hidden="true" />,
        title: label.description || undefined,
        choose: () => send({ type: 'labels', add: selected ? [] : [label.name], remove: selected ? [label.name] : [] }, [label])
      }
    })
    return [{ items: items.filter(({ name }) => onTop(name)) }, { items: items.filter(({ name }) => !onTop(name)) }]
  }
  return <Picker label="Labels" find="Find a label" what="labels" groups={groups} state={state} error={error} onClose={close} anchorRef={anchorRef} />
}

export function LabelPicker({ page, actions }: { page: Page; actions: PageActions }) {
  return (
    <PickerButton label="labels" title="Change labels">
      {(close, anchorRef) => <LabelList page={page} actions={actions} close={close} anchorRef={anchorRef} />}
    </PickerButton>
  )
}

function PeopleList({ page, role, actions, close, anchorRef }: {
  page: Page
  role: 'reviewers' | 'assignees'
  actions: PageActions
  close: () => void
  anchorRef: React.RefObject<HTMLButtonElement | null>
}) {
  const state = useChoices(actions.target, 'people')
  const { error, send } = useTicks(actions)
  const reviewers = useMemo(() => (role === 'reviewers' && 'reviews' in page ? reviewersOf(page) : []), [role, page])
  const people = useMemo(() => {
    const read = state.choices?.people ?? []
    const chosen = role === 'assignees'
      ? page.assignees
      // A bot reviews without being asked, so only one of the repository's people can be asked again.
      : reviewers.filter(({ name, asked }) => asked || read.some((login) => sameName(login, name))).map(({ name }) => name)
    return { chosen, all: [...chosen, ...read.filter((login) => !chosen.some((name) => sameName(name, login)) && !(role === 'reviewers' && sameName(login, page.author)))] }
  }, [state.choices, role, page, reviewers])
  const onTop = useOpenedWith(role === 'assignees' ? page.assignees : reviewers.map(({ name }) => name))
  const spoke = (name: string) => page.comments.some(({ author }) => sameName(author, name)) || sameName(page.author, name)
  const groups = (query: string): PickerGroup[] => {
    const items = people.all.map((name): PickerItem => {
      const reviewer = reviewers.find((other) => sameName(other.name, name))
      const again = reviewer !== undefined && !reviewer.asked
      const selected = people.chosen.some((other) => sameName(other, name))
      const remove = selected && !again
      return {
        name,
        selected,
        lead: <PersonMark name={name} mark={reviewer?.mark} outdated={reviewer?.outdated} />,
        note: again ? 'Ask again' : reviewer ? 'waiting' : undefined,
        title: reviewer ? `${name} ${reviewer.words}` : undefined,
        choose: () => send({ type: role, add: remove ? [] : [name], remove: remove ? [name] : [] })
      }
    }).filter(matching(query))
    const rest = items.filter(({ name }) => !onTop(name))
    const known = rest.filter(({ name }) => spoke(name))
    return [
      { items: items.filter(({ name }) => onTop(name)) },
      { title: 'In this conversation', items: known },
      { items: rest.filter((item) => !known.includes(item)) }
    ]
  }
  return <Picker label={role === 'reviewers' ? 'Reviewers' : 'Assignees'} find="Find a person" what="people" groups={groups} state={state} error={error} onClose={close} anchorRef={anchorRef} />
}

export function PeoplePicker({ page, role, actions }: { page: Page; role: 'reviewers' | 'assignees'; actions: PageActions }) {
  return (
    <PickerButton label={role} title={role === 'reviewers' ? 'Ask for a review' : 'Assign people'}>
      {(close, anchorRef) => <PeopleList page={page} role={role} actions={actions} close={close} anchorRef={anchorRef} />}
    </PickerButton>
  )
}
