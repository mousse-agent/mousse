import { useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { MAX_REMARK } from '../../shared/pullRequestRemarks'
import { FloatingPortal, useFloatingPosition } from '../lib/floatingLayer'
import { PullRequestMarkdown } from './PullRequestMarkdown'
import { PersonMark } from './PullRequestPickers'

/** Who and what `@` and `#` offer: people and numbers the app has read already. */
export interface Mentions {
  people: readonly string[]
  numbers: ReadonlyArray<{ number: number; title: string }>
}

interface Suggestion {
  key: string
  /** What is written for it, after the `@` or `#`. */
  value: string
  title?: string
}

const SHOWN = 6
/** An `@` or `#` at the start of a word, and what was typed after it. */
const TYPED = /(?:^|[\s(])([@#])([\w-]{0,40})$/

export function suggestionsFor(before: string, mentions: Mentions): { mark: '@' | '#'; typed: string; items: Suggestion[] } | null {
  const match = TYPED.exec(before)
  if (!match) return null
  const mark = match[1] as '@' | '#'
  const typed = match[2]
  const query = typed.toLowerCase()
  const items: Suggestion[] = mark === '@'
    ? mentions.people.filter((name) => name.toLowerCase().includes(query))
      .sort((a, b) => Number(b.toLowerCase().startsWith(query)) - Number(a.toLowerCase().startsWith(query)))
      .map((name) => ({ key: name, value: name }))
    : mentions.numbers.filter(({ number, title }) => String(number).startsWith(query) || (query !== '' && title.toLowerCase().includes(query)))
      .map(({ number, title }) => ({ key: String(number), value: String(number), title }))
  // Nothing left to offer once the only match is written out.
  if (items.length === 0 || (items.length === 1 && items[0].value.toLowerCase() === query)) return null
  return { mark, typed, items: items.slice(0, SHOWN) }
}

/** A box for a comment: Markdown with a preview, `@` and `#` suggestions, Ctrl or ⌘ and Enter to send. It grows with its text. */
export function RemarkInput({ value, onChange, label, placeholder = label, busy = false, preview = false, mentions, onSend, onEscape, inputRef, autoFocus, children, className = '' }: {
  value: string
  onChange: (value: string) => void
  label: string
  placeholder?: string
  /** On its way: it can't be changed. */
  busy?: boolean
  /** Shows how it will look in place of the text. */
  preview?: boolean
  mentions: () => Mentions
  onSend: () => void
  onEscape?: () => void
  inputRef?: RefObject<HTMLTextAreaElement | null>
  autoFocus?: boolean
  /** Its buttons. */
  children?: ReactNode
  className?: string
}) {
  const own = useRef<HTMLTextAreaElement>(null)
  const area = inputRef ?? own
  const list = useRef<HTMLDivElement>(null)
  const listId = useId()
  // The text before the caret, while it may end in a name; null while nothing is offered.
  const [before, setBefore] = useState<string | null>(null)
  const [active, setActive] = useState(0)
  const offered = useMemo(() => (before === null ? null : suggestionsFor(before, mentions())), [before])
  const style = useFloatingPosition({ open: offered !== null, anchorRef: area, contentRef: list, placement: 'above-start', gap: 6, deps: [offered] })
  const index = offered ? Math.min(active, offered.items.length - 1) : 0

  const look = () => {
    const element = area.current
    setActive(0)
    setBefore(element && element.selectionStart === element.selectionEnd && document.activeElement === element ? element.value.slice(0, element.selectionStart) : null)
  }
  const pick = (item: Suggestion) => {
    const element = area.current
    if (!element || !offered || before === null) return
    const start = before.length - offered.typed.length
    const next = `${value.slice(0, start)}${item.value} ${value.slice(before.length)}`
    const caret = start + item.value.length + 1
    onChange(next)
    setBefore(null)
    requestAnimationFrame(() => { element.focus(); element.setSelectionRange(caret, caret) })
  }
  const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault()
      onSend()
    } else if (offered && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      setActive((index + (event.key === 'ArrowDown' ? 1 : -1) + offered.items.length) % offered.items.length)
    } else if (offered && (event.key === 'Enter' || event.key === 'Tab')) {
      event.preventDefault()
      pick(offered.items[index])
    } else if (event.key === 'Escape' && (offered || onEscape)) {
      event.preventDefault()
      event.stopPropagation()
      if (offered) setBefore(null)
      else onEscape?.()
    }
  }
  return (
    <div className={`pr-write ${className}`}>
      {preview ? <div className="pr-write-preview">{value.trim() ? <PullRequestMarkdown text={value} /> : <p className="pr-panel-note">Nothing to preview.</p>}</div> : (
        <textarea
          ref={area}
          rows={1}
          className="pr-write-text"
          aria-label={label}
          placeholder={placeholder}
          maxLength={MAX_REMARK}
          value={value}
          readOnly={busy}
          autoFocus={autoFocus}
          aria-autocomplete="list"
          aria-controls={offered ? listId : undefined}
          aria-activedescendant={offered ? `${listId}-${index}` : undefined}
          onChange={(event) => { onChange(event.target.value); look() }}
          onClick={look}
          onKeyUp={(event) => { if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Home' || event.key === 'End') look() }}
          onBlur={() => setBefore(null)}
          onKeyDown={keys}
        />
      )}
      {children}
      {offered && (
        <FloatingPortal>
          <div ref={list} id={listId} className="row-menu pr-suggest" role="listbox" aria-label={offered.mark === '@' ? 'People' : 'Issues and pull requests'} style={style} onMouseDown={(event) => event.preventDefault()}>
            {offered.items.map((item, at) => (
              <button key={item.key} id={`${listId}-${at}`} type="button" role="option" tabIndex={-1} aria-selected={at === index} data-active={at === index || undefined} className="row-menu-item has-icon" onMouseMove={() => setActive(at)} onClick={() => pick(item)}>
                {offered.mark === '@' ? <PersonMark name={item.value} /> : <span className="pr-panel-number">#{item.value}</span>}
                <span className="pr-suggest-title">{item.title ?? item.value}</span>
              </button>
            ))}
          </div>
        </FloatingPortal>
      )}
    </div>
  )
}
