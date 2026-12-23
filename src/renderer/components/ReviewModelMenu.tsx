import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react'
import { Check, ChevronDown, ChevronRight, Search } from '../lib/icons'
import { FloatingPortal, useFloatingPosition, type FloatingPlacement } from '../lib/floatingLayer'
import { ProviderIcon } from '../lib/providerIcons'
import { matchReviewModels, reviewPickOf, useReviewModels, type ReviewAccount, type ReviewMatch, type ReviewModel, type ReviewPick } from '../lib/modelReviewTargets'
import { reasoningLevelLabel } from '../../shared/modelVariants'
import { MarkedText, markQuery } from './ComposerSuggestionList'
import '../styles/composerReview.css'

/** A row of a model list: a section heading, a model (one account or several), or one account of a model. */
export type ReviewMenuRow =
  | { kind: 'head'; key: string; text: string }
  | { kind: 'model'; key: string; match: ReviewMatch; expanded: boolean }
  | { kind: 'account'; key: string; model: ReviewModel; account: ReviewAccount }

const HEADINGS: Record<ReviewModel['rank'], string> = { favorite: 'Favorites', recent: 'Recent', catalog: 'Models' }

/**
 * The rows of a model list for `query`: models best match first, each model with several accounts followed by them
 * while expanded (or while the query names one of its accounts). `headings` adds Favorites / Recent / Models headings
 * while nothing is typed.
 */
export function reviewMenuRows(models: readonly ReviewModel[], options: { query: string; expanded: ReadonlySet<string>; headings?: boolean; limit?: number }): ReviewMenuRow[] {
  const matches = matchReviewModels(models, options.query, options.limit)
  const rows: ReviewMenuRow[] = []
  let heading: string | null = null
  for (const match of matches) {
    if (options.headings && !options.query.trim() && HEADINGS[match.model.rank] !== heading) {
      heading = HEADINGS[match.model.rank]
      rows.push({ kind: 'head', key: `head:${heading}`, text: heading })
    }
    const multi = match.model.accounts.length > 1
    const expanded = multi && (options.expanded.has(match.model.key) || match.account !== undefined)
    rows.push({ kind: 'model', key: `model:${match.model.key}`, match, expanded })
    if (expanded) for (const account of match.model.accounts) rows.push({ kind: 'account', key: `account:${match.model.key}:${account.instanceId}`, model: match.model, account })
  }
  return rows
}

/** The account rows of one model: the account dropdown beside a chosen model. */
export function reviewAccountRows(model: ReviewModel): ReviewMenuRow[] {
  return model.accounts.map((account) => ({ kind: 'account' as const, key: `account:${model.key}:${account.instanceId}`, model, account }))
}

/** Whether a row can be picked: a model with an account that is ready, or an account that is ready. */
export function reviewRowPickable(row: ReviewMenuRow | undefined): boolean {
  if (!row || row.kind === 'head') return false
  if (row.kind === 'account') return row.account.status === 'ready'
  return (row.match.account ?? row.match.model.defaultAccount).status === 'ready'
}

/** What a picked row runs on. */
export function reviewRowPick(row: ReviewMenuRow): ReviewPick | null {
  if (row.kind === 'head') return null
  if (row.kind === 'account') return reviewPickOf({ model: row.model, account: row.account })
  return reviewPickOf(row.match)
}

function readyCount(model: ReviewModel): number {
  return model.accounts.filter((account) => account.status === 'ready').length
}

/**
 * The quiet line under a model's name: its account, how many of its accounts are ready when it has several, and the
 * level the query named.
 */
export function reviewModelDetail(match: ReviewMatch): string {
  const { model } = match
  const account = match.account ?? model.defaultAccount
  const level = match.effort ? ` · ${reasoningLevelLabel(match.effort)}` : ''
  if (model.accounts.length === 1) return account.status === 'ready' ? `${account.label}${level}` : `${account.label} · ${account.statusText}`
  const ready = readyCount(model)
  return ready === 0 ? `No account ready · ${model.accounts.length} accounts` : `${account.label} · ${ready} of ${model.accounts.length} ready${level}`
}

/** A model row: its provider's logo, its name with the query marked, and its account line. */
export function ReviewModelRowContent({ match, query = '', expanded, onToggle }: { match: ReviewMatch; query?: string; expanded?: boolean; onToggle?: () => void }) {
  const account = match.account ?? match.model.defaultAccount
  const multi = match.model.accounts.length > 1
  return (
    <span className="composer-suggestion-row">
      <span className="composer-suggestion-icon" aria-hidden>
        <ProviderIcon providerId={account.instanceId} size={14} />
      </span>
      <span className="composer-suggestion-text">
        <span className="composer-command-suggestion-name"><MarkedText segments={markQuery(match.model.label, query.split(':')[0] ?? '')} /></span>
        <span className="composer-command-suggestion-description">{reviewModelDetail(match)}</span>
      </span>
      {/* The row is itself a button or option, so the chevron is no control of its own: a click on it toggles, and */}
      {/* the keyboard opens and closes the accounts with Right and Left. */}
      {multi && onToggle ? (
        <span
          className="review-menu-expand"
          aria-hidden
          title={expanded ? 'Hide accounts' : 'Show accounts'}
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.preventDefault()
            event.stopPropagation()
            onToggle()
          }}
        >
          {expanded ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
        </span>
      ) : null}
    </span>
  )
}

/** An account row: a status dot, the account's name, and why it can't run when it can't. */
export function ReviewAccountRowContent({ account, checked, nested }: { account: ReviewAccount; checked?: boolean; nested?: boolean }) {
  return (
    <span className={`review-account-row${nested ? ' nested' : ''}`}>
      <span className="review-status-dot" data-status={account.status} aria-hidden />
      <span className="review-account-name">{account.label}</span>
      {account.statusText ? <span className="review-account-status" data-status={account.status}>{account.statusText}</span> : null}
      {checked ? <Check size={14} className="review-account-check" aria-label="Chosen" /> : null}
    </span>
  )
}

export interface ReviewModelMenuProps {
  anchorRef: RefObject<HTMLElement | null>
  /** The models to choose from; with `accountsOf`, only that model's accounts are listed. */
  models: readonly ReviewModel[]
  accountsOf?: ReviewModel
  /** The account chosen now, checked in the list. */
  selected?: { instanceId: string; model: string }
  onPick: (pick: ReviewPick) => void
  onClose: () => void
  placement?: FloatingPlacement
  label: string
}

/**
 * The floating model list Review with… and an account dropdown open: a search field, then models (Favorites, Recent,
 * Models), each with several accounts expandable to them. Arrows move, Right and Left open and close a model's
 * accounts, Enter picks, Escape closes. An account that can't run now is greyed with the reason beside it.
 */
export function ReviewModelMenu({ anchorRef, models, accountsOf, selected, onPick, onClose, placement = 'below-start', label }: ReviewModelMenuProps) {
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const panelRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const rows = useMemo(
    () => (accountsOf ? reviewAccountRows(accountsOf) : reviewMenuRows(models, { query, expanded, headings: true })),
    [accountsOf, models, query, expanded]
  )
  const pickable = rows.map((row) => row.kind !== 'head')
  const firstPickable = Math.max(0, rows.findIndex((row) => reviewRowPickable(row)))
  const [active, setActive] = useState(firstPickable)
  const activeIndex = active < rows.length && pickable[active] ? active : firstPickable
  const style = useFloatingPosition({ open: true, anchorRef, contentRef: panelRef, placement, gap: 4, deps: [rows.length] })

  useEffect(() => {
    if (accountsOf) panelRef.current?.focus()
    else searchRef.current?.focus()
  }, [accountsOf])

  useEffect(() => {
    const pointer = (event: MouseEvent) => {
      const target = event.target as Node
      if (!panelRef.current?.contains(target) && !anchorRef.current?.contains(target)) onClose()
    }
    document.addEventListener('mousedown', pointer)
    return () => document.removeEventListener('mousedown', pointer)
  }, [anchorRef, onClose])

  useEffect(() => {
    panelRef.current?.querySelector(`[data-row-index="${activeIndex}"]`)?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIndex])

  const toggle = (key: string, open?: boolean) => {
    setExpanded((current) => {
      const next = new Set(current)
      if (open ?? !next.has(key)) next.add(key)
      else next.delete(key)
      return next
    })
  }
  const pick = (index: number) => {
    const row = rows[index]
    if (!row || !reviewRowPickable(row)) return
    const chosen = reviewRowPick(row)
    if (chosen) onPick(chosen)
  }
  const move = (step: 1 | -1) => {
    if (!rows.length) return
    let index = activeIndex
    for (let tries = 0; tries < rows.length; tries++) {
      index = (index + step + rows.length) % rows.length
      if (pickable[index]) {
        setActive(index)
        return
      }
    }
  }
  const onKeyDown = (event: ReactKeyboardEvent) => {
    // Keys that compose text (an input method's candidates) are the input method's.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    const row = rows[activeIndex]
    // Left and Right move the caret in typed text; they open and close accounts only where the caret can't move.
    const input = event.target instanceof HTMLInputElement ? event.target : null
    const caretCanMove = input !== null && input.value !== '' && (
      input.selectionStart !== input.selectionEnd ||
      (event.key === 'ArrowLeft' ? (input.selectionStart ?? 0) > 0 : (input.selectionEnd ?? 0) < input.value.length)
    )
    if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && caretCanMove) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      move(event.key === 'ArrowDown' ? 1 : -1)
    } else if (event.key === 'ArrowRight' && row?.kind === 'model' && row.match.model.accounts.length > 1 && !row.expanded) {
      event.preventDefault()
      toggle(row.match.model.key, true)
    } else if (event.key === 'ArrowLeft' && row && row.kind !== 'head' && !accountsOf) {
      const key = row.kind === 'model' ? row.match.model.key : row.model.key
      if (!expanded.has(key)) return
      event.preventDefault()
      toggle(key, false)
      setActive(rows.findIndex((entry) => entry.kind === 'model' && entry.match.model.key === key))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      pick(activeIndex)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
      anchorRef.current?.focus?.()
    } else if (event.key === 'Tab') {
      onClose()
    }
  }

  return (
    <FloatingPortal>
      <div
        ref={panelRef}
        className="review-menu scrollbar-ultra-thin"
        role="dialog"
        aria-label={label}
        tabIndex={-1}
        style={style}
        onKeyDown={onKeyDown}
        onMouseDown={(event) => event.stopPropagation()}
        onPointerDown={(event) => event.stopPropagation()}
      >
        {!accountsOf && (
          <label className="review-menu-search">
            <Search size={14} aria-hidden />
            <input
              ref={searchRef}
              value={query}
              placeholder="Model or account"
              aria-label="Find a model or account"
              aria-controls="review-menu-list"
              aria-activedescendant={rows[activeIndex] ? `review-menu-row-${activeIndex}` : undefined}
              spellCheck={false}
              onChange={(event) => {
                setQuery(event.target.value)
                setActive(0)
              }}
            />
          </label>
        )}
        <div id="review-menu-list" role="listbox" aria-label={label} className="review-menu-list">
          {rows.length === 0 && <div className="composer-command-suggestion-empty">No model matches</div>}
          {rows.map((row, index) => {
            if (row.kind === 'head') return <div key={row.key} className="review-menu-head" role="presentation">{row.text}</div>
            const disabled = !reviewRowPickable(row)
            const reason = row.kind === 'account' ? row.account.statusText : disabled ? reviewModelDetail(row.match) : undefined
            return (
              <div
                key={row.key}
                id={`review-menu-row-${index}`}
                data-row-index={index}
                role="option"
                aria-selected={index === activeIndex}
                aria-disabled={disabled || undefined}
                title={disabled ? reason : undefined}
                className={`composer-command-suggestion review-menu-row${index === activeIndex ? ' selected' : ''}`}
                onMouseMove={() => { if (index !== activeIndex) setActive(index) }}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => pick(index)}
              >
                {row.kind === 'model' ? (
                  <ReviewModelRowContent match={row.match} query={query} expanded={row.expanded} onToggle={() => toggle(row.match.model.key)} />
                ) : (
                  <ReviewAccountRowContent
                    account={row.account}
                    nested={!accountsOf}
                    checked={selected?.instanceId === row.account.instanceId && selected.model === row.model.model}
                  />
                )}
              </div>
            )
          })}
        </div>
      </div>
    </FloatingPortal>
  )
}

export interface ReviewEffortMenuProps {
  anchorRef: RefObject<HTMLElement | null>
  /** The levels to choose from, lowest first. */
  levels: readonly string[]
  /** The level chosen now, checked in the list. */
  selected?: string
  onPick: (effort: string) => void
  onClose: () => void
  label: string
  /** Where focus goes when Escape closes the list; the button that opened it otherwise. */
  returnFocus?: () => void
}

/**
 * The floating list of a review model's reasoning levels, beside the review's account: Up and Down move, Enter picks,
 * Escape closes. It opens on the chosen level.
 */
export function ReviewEffortMenu({ anchorRef, levels, selected, onPick, onClose, label, returnFocus }: ReviewEffortMenuProps) {
  const panelRef = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState(() => Math.max(0, selected ? levels.indexOf(selected) : 0))
  const style = useFloatingPosition({ open: true, anchorRef, contentRef: panelRef, placement: 'above-start', gap: 4, deps: [levels.length] })

  useEffect(() => {
    panelRef.current?.focus()
  }, [])

  useEffect(() => {
    const pointer = (event: MouseEvent) => {
      const target = event.target as Node
      if (!panelRef.current?.contains(target) && !anchorRef.current?.contains(target)) onClose()
    }
    document.addEventListener('mousedown', pointer)
    return () => document.removeEventListener('mousedown', pointer)
  }, [anchorRef, onClose])

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      setActive((index) => (index + step + levels.length) % levels.length)
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      setActive(event.key === 'Home' ? 0 : levels.length - 1)
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      const level = levels[active]
      if (level) onPick(level)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
      if (returnFocus) returnFocus()
      else anchorRef.current?.focus?.()
    } else if (event.key === 'Tab') {
      onClose()
    }
  }

  return (
    <FloatingPortal>
      <div
        ref={panelRef}
        className="review-menu review-effort-menu"
        role="listbox"
        aria-label={label}
        aria-activedescendant={levels[active] ? `review-effort-${levels[active]}` : undefined}
        tabIndex={-1}
        style={style}
        onKeyDown={onKeyDown}
        onMouseDown={(event) => event.stopPropagation()}
        onPointerDown={(event) => event.stopPropagation()}
      >
        {levels.map((level, index) => (
          <div
            key={level}
            id={`review-effort-${level}`}
            role="option"
            aria-selected={index === active}
            className={`composer-command-suggestion review-menu-row${index === active ? ' selected' : ''}`}
            onMouseMove={() => { if (index !== active) setActive(index) }}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onPick(level)}
          >
            <span className="review-account-row">
              <span className="review-account-name">{reasoningLevelLabel(level)}</span>
              {level === selected ? <Check size={14} className="review-account-check" aria-label="Chosen" /> : null}
            </span>
          </div>
        ))}
      </div>
    </FloatingPortal>
  )
}

/** The model list Review with… opens (a reply's toolbar, selected text); the models are read only while it is open. */
export function ReviewWithMenu({ anchorRef, onPick, onClose }: { anchorRef: RefObject<HTMLElement | null>; onPick: (pick: ReviewPick) => void; onClose: () => void }) {
  const models = useReviewModels()
  return <ReviewModelMenu anchorRef={anchorRef} models={models} onPick={onPick} onClose={onClose} placement="below-start" label="Review with" />
}
