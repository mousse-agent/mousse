import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type RefObject, type SyntheticEvent } from 'react'
import { Check } from '../../lib/icons'
import { FloatingPortal, useFloatingPosition } from '../../lib/floatingLayer'
import type { BrowserSelectPicker } from '../../../shared/browser/types'
import '../../styles/select.css'

/** How many options Page Up and Page Down pass over. */
const PAGE_STEP = 10
/** Letters typed within this long find an option together ("ca" for Canada). */
const TYPEAHEAD_MS = 800

/** The first option at or past `from` in `step`'s direction that can be chosen, else `stay` (none there can be). */
function nextEnabled(options: BrowserSelectPicker['options'], from: number, step: number, stay: number): number {
  for (let index = from; index >= 0 && index < options.length; index += step) {
    if (!options[index]!.disabled) return index
  }
  return stay
}

/** Where the list starts: on the chosen option, else the first that can be chosen. */
function startAt(picker: BrowserSelectPicker): number {
  const chosen = picker.options.findIndex((option) => option.index === picker.selected && !option.disabled)
  return chosen >= 0 ? chosen : nextEnabled(picker.options, 0, 1, 0)
}

/**
 * The list of a page's dropdown, drawn by the view under the dropdown in the picture: a browser without a
 * window never draws it. It opens with the keyboard on it, the chosen option lit, and works as a dropdown's
 * list does: the arrows, Home, End, Page Up and Page Down move, letters find an option, Enter or Space (or a
 * click) chooses, and Escape, Tab or a press elsewhere closes it (a press on the picture goes to the page too).
 */
export function PageDropdown({ picker, viewport, frame, label, choose, close }: {
  picker: BrowserSelectPicker
  /** The page's size in CSS pixels, as the picture shows it. */
  viewport: { width: number; height: number }
  /** The picture: a press on it is the page's, and closes the list there. */
  frame: RefObject<HTMLElement | null>
  /** The list's name for assistive technology. */
  label: string
  choose(option: BrowserSelectPicker['options'][number]): void
  close(): void
}) {
  const anchor = useRef<HTMLSpanElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState(() => startAt(picker))
  const typed = useRef({ text: '', at: 0 })
  const style = useFloatingPosition({ open: true, anchorRef: anchor, contentRef: list, placement: 'below-start', gap: 2, deps: [picker] })
  const closeRef = useRef(close)
  closeRef.current = close

  useEffect(() => { list.current?.focus({ preventScroll: true }) }, [])
  useLayoutEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-row="${active}"]`)?.scrollIntoView?.({ block: 'nearest' })
  }, [active, style.visibility])
  // A press anywhere but the list or the picture closes it; the picture's press closes it where the page gets it.
  useEffect(() => {
    const away = (event: PointerEvent) => {
      const target = event.target as Node
      if (list.current?.contains(target) || frame.current?.contains(target)) return
      closeRef.current()
    }
    document.addEventListener('pointerdown', away, true)
    return () => document.removeEventListener('pointerdown', away, true)
  }, [frame])

  const options = picker.options
  const pick = (row: number) => {
    const option = options[row]
    if (option && !option.disabled) choose(option)
  }
  const find = (key: string) => {
    const now = Date.now()
    const text = (now - typed.current.at < TYPEAHEAD_MS ? typed.current.text : '') + key.toLowerCase()
    typed.current = { text, at: now }
    // One letter again and again steps through the options it starts; more letters find the first that starts with them.
    const same = [...text].every((letter) => letter === text[0])
    const from = same && text.length > 1 ? active + 1 : text.length === 1 ? active + 1 : active
    const prefix = same && text.length > 1 ? text[0]! : text
    for (let offset = 0; offset < options.length; offset += 1) {
      const row = (from + offset) % options.length
      const option = options[row]!
      if (!option.disabled && option.label.toLowerCase().startsWith(prefix)) {
        setActive(row)
        return
      }
    }
  }
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // The list's keys are its own: none reaches the picture or the app.
    event.stopPropagation()
    const last = options.length - 1
    switch (event.key) {
      case 'ArrowDown': event.preventDefault(); setActive(nextEnabled(options, Math.min(last, active + 1), 1, active)); return
      case 'ArrowUp': event.preventDefault(); setActive(nextEnabled(options, Math.max(0, active - 1), -1, active)); return
      case 'Home': event.preventDefault(); setActive(nextEnabled(options, 0, 1, active)); return
      case 'End': event.preventDefault(); setActive(nextEnabled(options, last, -1, active)); return
      case 'PageDown': event.preventDefault(); setActive(nextEnabled(options, Math.min(last, active + PAGE_STEP), 1, active)); return
      case 'PageUp': event.preventDefault(); setActive(nextEnabled(options, Math.max(0, active - PAGE_STEP), -1, active)); return
      case 'Enter': event.preventDefault(); pick(active); return
      case 'Escape': case 'Tab': event.preventDefault(); close(); return
      case ' ':
        event.preventDefault()
        // A space inside a word being typed finds; on its own it chooses.
        if (typed.current.text && Date.now() - typed.current.at < TYPEAHEAD_MS) find(' ')
        else pick(active)
        return
      default:
        if ([...event.key].length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          event.preventDefault()
          find(event.key)
        }
    }
  }
  // Presses and the menu key in the list are the list's, never the picture's (the list is drawn over it, outside it).
  const own = (event: SyntheticEvent) => event.stopPropagation()

  const box = picker.box
  const at: CSSProperties = {
    left: `${(box.x / viewport.width) * 100}%`,
    top: `${(box.y / viewport.height) * 100}%`,
    width: `${(box.width / viewport.width) * 100}%`,
    height: `${(box.height / viewport.height) * 100}%`
  }
  let group: string | undefined
  return <>
    <span ref={anchor} className="watched-browser-dropdown-anchor" style={at} aria-hidden />
    <FloatingPortal>
      <div ref={list} role="listbox" aria-label={label} tabIndex={-1} className="ui-select-list scrollbar-ultra-thin watched-browser-dropdown" style={style}
        aria-activedescendant={options[active] ? `watched-browser-dropdown-${active}` : undefined}
        onKeyDown={onKeyDown} onPointerDown={own} onPointerMove={own} onPointerUp={own} onContextMenu={(event) => { event.preventDefault(); own(event) }}>
        {options.map((option, row) => {
          const header = option.group !== undefined && option.group !== group ? option.group : undefined
          const separated = option.group === undefined && group !== undefined
          group = option.group
          const chosen = option.index === picker.selected
          return <div key={option.index} role="presentation">
            {header !== undefined && <div className="ui-select-group" role="presentation">{header}</div>}
            {separated && <div className="ui-select-separator" role="presentation" />}
            <div id={`watched-browser-dropdown-${row}`} data-row={row} role="option" aria-selected={chosen} aria-disabled={option.disabled || undefined}
              className={`ui-select-option${row === active ? ' active' : ''}${chosen ? ' selected' : ''}${option.disabled ? ' disabled' : ''}`}
              onMouseMove={() => { if (!option.disabled && row !== active) setActive(row) }}
              onClick={() => pick(row)}>
              <span className="ui-select-check" aria-hidden="true">{chosen && <Check size={14} strokeWidth={2} />}</span>
              <span className="ui-select-option-text"><span className="ui-select-option-label">{option.label || ' '}</span></span>
            </div>
          </div>
        })}
      </div>
    </FloatingPortal>
  </>
}
