import { useContext, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type MouseEvent, type ReactNode } from 'react'
import type { PullRequestChange } from '../../shared/pullRequestChanges'
import { ChevronDown, Pencil } from '../lib/icons'
import { PullRequestMarkdown, TaskTicksContext } from './PullRequestMarkdown'
import type { PageActions } from './PullRequestPickers'
import { JumpContext, useKept } from './pullRequestPanelMemory'
import { PANEL_LIMITS, commentText, openExternalUrl, showFirst, showLast } from './pullRequestPanelLogic'
import { withTask } from './pullRequestTasks'

/**
 * A list that draws some of its items and gives the rest on request, so a pull request with thousands of remarks stays
 * light. With `newest` it starts at the end: the last items show, in their order, and the button above adds earlier ones.
 */
export function LimitedList<T>({
  name,
  items,
  initial = PANEL_LIMITS.listed,
  newest = false,
  noun,
  className,
  label,
  holds,
  render
}: {
  /** Unique in the panel; how many show is remembered under it. */
  name: string
  items: readonly T[]
  initial?: number
  newest?: boolean
  noun: { one: string; many: string }
  className: string
  label?: string
  /** Whether an item has the remark a link leads to: the list then shows enough to reach it. */
  holds?: (item: T, remark: string) => boolean
  render: (item: T, index: number) => ReactNode
}) {
  const [shown, setShown] = useKept<number>(`shown:${name}`, initial)
  const jump = useContext(JumpContext)
  useLayoutEffect(() => {
    const at = jump && holds ? items.findIndex((item) => holds(item, jump.id)) : -1
    const reach = newest ? items.length - at : at + 1
    if (at >= 0 && reach > shown) setShown(reach)
  }, [jump])
  const visible = newest ? showLast(items, shown) : showFirst(items, shown)
  const next = Math.min(PANEL_LIMITS.step, visible.hidden)
  const more = visible.hidden > 0 && (
    <button type="button" className="pr-panel-more" onClick={() => setShown(shown + PANEL_LIMITS.step)}>
      Show {next} {newest ? 'earlier' : 'more'} {next === 1 ? noun.one : noun.many}
      {visible.hidden > next && <span className="pr-panel-more-count">{visible.hidden} not shown</span>}
    </button>
  )
  return (
    <>
      {newest && more}
      <ul className={className} aria-label={label}>
        {visible.items.map((item, index) => render(item, index))}
      </ul>
      {!newest && more}
    </>
  )
}

/** A part of the page under a title that stays on top while it is read, and folds it. `fold` is unique in the panel. */
export function Section({ title, fold, count, tools, action, remarks = false, children }: {
  title: string
  fold: string
  count?: ReactNode
  /** At the title's end while the part is open. */
  tools?: ReactNode
  action?: ReactNode
  /** The remarks are in it: a link to one opens it. */
  remarks?: boolean
  children?: ReactNode
}) {
  const [open, setOpen] = useKept(`section:${fold}`, true)
  const jump = useContext(JumpContext)
  useLayoutEffect(() => { if (jump && remarks) setOpen(true) }, [jump])
  const box = useRef<HTMLElement>(null)
  const toggle = () => {
    setOpen(!open)
    // Folded from far down, its title stays where it is read.
    if (open) requestAnimationFrame(() => box.current?.scrollIntoView({ block: 'nearest' }))
  }
  return (
    <section ref={box} className="pr-panel-section" aria-label={title} data-section={fold}>
      <h3 className="pr-panel-section-title">
        <button type="button" className="pr-panel-section-toggle" aria-expanded={open} onClick={toggle}>
          <ChevronDown size={13} strokeWidth={2} aria-hidden="true" className="pr-panel-toggle-chevron" />
          {title}
          {count !== undefined && <span className="pr-panel-count">{count}</span>}
        </button>
        {open && tools}
        {action}
      </h3>
      {open && children}
    </section>
  )
}

/** The height a long remark is cut at (`.pr-panel-clip` in the stylesheet), and how much longer one may be and still show whole. */
const CLIP_HEIGHT = 240
const CLIP_SLACK = 60

/** A remark cut at `CLIP_HEIGHT` with a fade when it is longer, and a button for all of it. */
function Clipped({ name, children }: { name: string; children: ReactNode }) {
  // Whether it is long is remembered too, so the panel has the same height, and place, when it comes back.
  const [long, setLong] = useKept(`long:${name}`, false)
  const [full, setFull] = useKept(`full:${name}`, false)
  const box = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const clipped = long && !full

  useLayoutEffect(() => {
    const element = content.current
    if (!element) return
    const measure = () => setLong(element.offsetHeight > CLIP_HEIGHT + CLIP_SLACK)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    // An image that loads or a narrower panel can make it long later.
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  // A link reached by keyboard under the fade is shown.
  const showFocused = (event: FocusEvent<HTMLElement>) => {
    if (clipped && box.current && event.target.getBoundingClientRect().bottom > box.current.getBoundingClientRect().bottom) setFull(true)
  }
  // A part folded in it opens to its end, not under the fade.
  const showOpened = (event: MouseEvent<HTMLElement>) => {
    if (!full && (event.target as Element).closest('summary')) setFull(true)
  }
  const toggle = () => {
    setFull(!full)
    // Its start stays on screen when the end the button was at goes away.
    if (full) requestAnimationFrame(() => box.current?.scrollIntoView({ block: 'nearest' }))
  }
  return (
    <>
      <div ref={box} className="pr-panel-clip" data-clipped={clipped || undefined} onFocus={showFocused} onClick={showOpened}>
        <div ref={content}>{children}</div>
      </div>
      {long && (
        <button type="button" className="pr-panel-rest" aria-expanded={full} onClick={toggle}>
          {full ? 'Show less' : 'Show full comment'}
        </button>
      )}
    </>
  )
}

interface TextSaved { from: string; to: string }
/** Saves a text with one of its boxes ticked or not; resolves with why the host refused it, else null. */
export type SaveTasks = (text: TextSaved) => Promise<string | null>

export function savesTasks(actions: PageActions, changeOf: (text: TextSaved) => PullRequestChange): SaveTasks {
  return async (text) => {
    let changed = false
    const refused = await actions.change(changeOf(text), undefined, (_reason, code) => {
      changed = code === 'pull_request_text_changed'
      return true
    })
    // The page is read again after a refusal, so the box is there to tick in the new text.
    return changed ? 'The text changed on GitHub before this was saved. Tick the box again in the new text.' : refused
  }
}

/** The description, whole, with Edit where it can be changed; nothing for one with no words. */
export function Description({ of, onEdit, saveTasks }: { of: { body: string; bodyTruncated?: boolean; url: string }; onEdit: (() => void) | null; saveTasks: SaveTasks | null }) {
  if (!commentText(of.body)) return null
  const edit = onEdit && (
    <button type="button" className="pr-head-add pr-edit-open" title="Edit title and description" aria-label="Edit title and description" onClick={onEdit}>
      <Pencil size={14} strokeWidth={1.8} aria-hidden="true" />
    </button>
  )
  return (
    <Section title="Description" fold="description" action={edit}>
      <Body text={of.body} truncated={of.bodyTruncated === true} url={of.url} saveTasks={saveTasks} />
    </Section>
  )
}

/**
 * A remark's text: markdown without HTML comments. `clip` names a comment's, which is cut when it is long; a description
 * shows whole. With `saveTasks` its boxes can be ticked, except in a text that was cut when it was read.
 */
export function Body({ text, truncated, url, clip, saveTasks = null }: { text: string; truncated: boolean; url: string; clip?: string; saveTasks?: SaveTasks | null }) {
  const prepared = useMemo(() => commentText(text), [text])
  const [refused, setRefused] = useState<string | null>(null)
  const latest = useRef({ text, saveTasks })
  latest.current = { text, saveTasks }
  const tickable = saveTasks !== null && !truncated
  const ticks = useMemo(() => tickable
    ? {
        text: prepared,
        onTick: async (at: number, done: boolean) => {
          const { text: from, saveTasks: save } = latest.current
          const to = withTask(from, at, done)
          if (to === null || !save) return
          setRefused(null)
          setRefused(await save({ from, to }))
        }
      }
    : null, [prepared, tickable])
  if (!prepared) return null
  const content = (
    <>
      <TaskTicksContext.Provider value={ticks}><PullRequestMarkdown text={prepared} name={clip} /></TaskTicksContext.Provider>
      {refused && <p className="pr-panel-error" role="alert">{refused}</p>}
      {truncated && (
        <button type="button" className="pr-panel-rest" onClick={() => openExternalUrl(url)}>
          … open the full text on the host
        </button>
      )}
    </>
  )
  return clip ? <Clipped name={clip}>{content}</Clipped> : content
}
