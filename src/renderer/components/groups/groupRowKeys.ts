import type { KeyboardEvent } from 'react'

const ROW = '.group-row'
/** What the keyboard uses itself where it is open. */
const OWN_KEYS = 'input, textarea, select, [role="menu"], [role="dialog"], [role="slider"]'
const rowsOf = (log: HTMLElement) => [...log.querySelectorAll<HTMLElement>(ROW)]

/**
 * The messages of a transcript are one stop for the Tab key: the one the keyboard was on last, or the newest. It is set
 * here and not drawn, as every message would be drawn again with each step.
 */
export function keepTabStop(log: HTMLElement, row?: HTMLElement | null) {
  const stop = log.querySelector<HTMLElement>(`${ROW}[tabindex="0"]`)
  const next = row ?? (stop && log.contains(document.activeElement) ? stop : rowsOf(log).at(-1))
  if (next === stop) return
  if (stop) stop.tabIndex = -1
  if (next) next.tabIndex = 0
}

/**
 * The keyboard among messages: Up and Down go from one to the next, Home and End to the first and the last, Enter or
 * Right opens the replies, and Escape or going down from the newest leads back to the box (`leave`).
 */
export function onRowKeys(event: KeyboardEvent<HTMLElement>, leave: () => void) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  const log = event.currentTarget
  const target = event.target as HTMLElement
  const row = target.closest<HTMLElement>(ROW)
  // A menu or a dialog of a message is elsewhere in the page, though its events pass through here.
  if (!row || !log.contains(row) || target.closest(OWN_KEYS)) return
  const rows = rowsOf(log)
  const at = rows.indexOf(row)
  const onRow = target === row
  let next: HTMLElement | undefined
  if (event.key === 'ArrowUp') next = rows[Math.max(0, at - 1)]
  else if (event.key === 'ArrowDown') next = rows[at + 1]
  else if (event.key === 'Home' && onRow) next = rows[0]
  else if (event.key === 'End' && onRow) next = rows.at(-1)
  else if (event.key === 'Escape') next = undefined
  else if ((event.key === 'Enter' || event.key === 'ArrowRight') && onRow) {
    const open = row.querySelector<HTMLElement>('[data-replies-action]') ?? row.querySelector<HTMLElement>('[data-reply-action]:not(:disabled)')
    if (!open) return
    event.preventDefault()
    return open.click()
  } else return
  event.preventDefault()
  event.stopPropagation()
  if (!next) return leave()
  keepTabStop(log, next)
  next.focus({ preventScroll: true })
  next.scrollIntoView?.({ block: 'nearest' })
  // Above the first message there may be more: the transcript reads them once it is at its top.
  if (next === rows[0]) log.scrollTop = 0
}
