import { useRef, useState } from 'react'
import type { ChatReference, GitHubQuote } from '../../shared/chatReferences'
import { BookOpen, ChevronDown, ChevronRight, CircleX, ExternalLink, FileText, GitBranch, GitPullRequest, MessageSquare, X, type IconComponent } from '../lib/icons'
import { parseGitHubPage, routeLink } from '../utils/chatLinks'
import { CardPopover } from './sideCard/CardPopover'
import './gitHubQuotes.css'

/** What a message hands over from a pull request or issue: one row for each thing, which opens to the exact words the agent gets. */

const ICONS: Record<GitHubQuote['what'], IconComponent> = {
  check: CircleX, thread: MessageSquare, comment: MessageSquare, review: MessageSquare, description: FileText, branches: GitBranch, code: FileText, guide: BookOpen
}
/** Rows drawn before "Show 8 more". */
const ROWS_SHOWN = 4

/** "#45", the page the words are from. */
const pageNumber = (url: string): string => {
  const page = parseGitHubPage(url)
  return page ? `#${page.number}` : 'GitHub'
}

function Quote({ quote, page, opened = false }: { quote: GitHubQuote; page?: string; opened?: boolean }) {
  const [open, setOpen] = useState(opened)
  const Icon = ICONS[quote.what]
  const Chevron = open ? ChevronDown : ChevronRight
  return (
    <li>
      <button type="button" className="github-quote-row" aria-expanded={open} title={open ? undefined : 'Show what the agent gets'} onClick={() => setOpen(!open)}>
        <Icon size={13} strokeWidth={1.8} aria-hidden="true" data-what={quote.what} />
        <span className="github-quote-title">{quote.title}</span>
        {page && <span className="github-quote-page">{page}</span>}
        <Chevron size={13} strokeWidth={2} aria-hidden="true" />
      </button>
      {open && <pre className="scrollbar-ultra-thin" tabIndex={0} aria-label={quote.title}>{quote.text}</pre>}
    </li>
  )
}

/** `opened` shows the words of a single quote at once. */
export function GitHubCard({ reference, opened }: { reference: ChatReference; opened?: boolean }) {
  const { title, url = '', quotes = [], leftOut = 0 } = reference
  const [all, setAll] = useState(false)
  const shown = all ? quotes : quotes.slice(0, ROWS_SHOWN)
  const page = pageNumber(url)
  const open = (
    <button type="button" className="github-quotes-open" title={`Open ${page}`} aria-label={`Open ${page}`} onClick={() => routeLink(url)}>
      <ExternalLink size={13} strokeWidth={1.8} aria-hidden="true" />
    </button>
  )
  const one = quotes.length === 1
  return (
    <div className="github-quotes" role="group" aria-label={title}>
      {!one && <div className="github-quotes-head"><GitPullRequest size={13} strokeWidth={1.8} aria-hidden="true" /><span className="github-quote-title">{title}</span>{open}</div>}
      <ul data-one={one || undefined}>{shown.map((quote, index) => <Quote key={index} quote={quote} page={one ? page : undefined} opened={one && opened} />)}</ul>
      {one && open}
      {quotes.length > shown.length && <button type="button" className="github-quotes-more" onClick={() => setAll(true)}>Show {quotes.length - shown.length} more</button>}
      {leftOut > 0 && <p className="github-quotes-left">{leftOut} more left out, to keep the message short</p>}
    </div>
  )
}

/** The same in the message box: a pill that shows the card, and can be taken out. */
export function GitHubPill({ reference, onRemove }: { reference: ChatReference; onRemove?: () => void }) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const Icon = ICONS[reference.quotes?.length === 1 ? reference.quotes[0].what : 'thread']
  return (
    <span className="composer-attachment-pill composer-reference-pill">
      <button ref={anchor} type="button" className="composer-reference-link" aria-haspopup="dialog" aria-expanded={open} title="Show what the agent gets" onClick={() => setOpen(!open)}>
        <Icon size={12} strokeWidth={2} />
        <span>{reference.title}</span>
      </button>
      {onRemove && <button type="button" className="composer-attachment-remove" onClick={onRemove} aria-label={`Remove ${reference.title}`}><X size={12} /></button>}
      <CardPopover open={open} anchorRef={anchor} placement="above-start" label={reference.title} className="github-quotes-popover" onClose={() => setOpen(false)}>
        <GitHubCard reference={reference} opened />
      </CardPopover>
    </span>
  )
}
