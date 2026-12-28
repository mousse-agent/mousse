import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, Plus, X } from '../../lib/icons'
import { SearchField } from './GroupEditors'

export type ChipItem = {
  id: string
  name: string
  mark?: string
  leading?: ReactNode
  detail?: string
  /** Stands for several others: it is ticked in the menu, and those have the chips. */
  several?: true
}
const called = ({ name, mark }: ChipItem) => (mark ? `${name}, ID ${mark}` : name)

/** Chosen ones as chips, and a menu to tick more. Each tick counts at once, so closing the menu any way keeps them. */
export function ChipPicker({ items, chosen, onToggle, disabled, label, open: always }: {
  items: ChipItem[]
  chosen: readonly string[]
  onToggle(id: string): void
  disabled: boolean
  label: string
  /** The menu is all there is, and stays. */
  open?: boolean
}) {
  const [adding, setAdding] = useState(!!always)
  const [query, setQuery] = useState('')
  const root = useRef<HTMLDivElement>(null)
  const add = useRef<HTMLButtonElement>(null)
  const wanted = query.trim().toLowerCase()
  const shown = items.filter((item) => item.name.toLowerCase().includes(wanted))
  useEffect(() => {
    if (!adding || always) return
    // The whole click, not the press: closing moves what is under the menu, and the press would miss it.
    const outside = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node)) setAdding(false)
    }
    document.addEventListener('click', outside, true)
    return () => document.removeEventListener('click', outside, true)
  }, [adding, always])
  return (
    <div className="group-chips" ref={root}>
      {items
        .filter((item) => !item.several && chosen.includes(item.id))
        .map((item) => (
          <button key={item.id} type="button" className="group-chip" disabled={disabled} title="Remove" aria-label={'Remove ' + called(item)} onClick={() => onToggle(item.id)}>
            {item.name}
            {item.mark && <small>ID {item.mark}</small>}
            <X size={12} aria-hidden="true" />
          </button>
        ))}
      {!always && (
        <button ref={add} type="button" className="group-chip is-add" disabled={disabled} aria-expanded={adding} aria-label={label} onClick={() => setAdding((now) => !now)}>
          <Plus size={12} aria-hidden="true" />
          Add
        </button>
      )}
      {adding && !disabled && (
        <div
          className="group-chip-menu"
          data-open={always || undefined}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || always) return
            event.stopPropagation()
            event.preventDefault()
            setAdding(false)
            add.current?.focus()
          }}
        >
          {items.length > 8 && <SearchField title="People" query={query} onQuery={setQuery} />}
          <div role="group" aria-label={label}>
            {shown.map((item) => (
              <button key={item.id} type="button" role="checkbox" aria-checked={chosen.includes(item.id)} aria-label={called(item)} className="ui-select-option" onClick={() => onToggle(item.id)}>
                {item.leading}
                <span className="group-responder-name">{item.name}</span>
                {(item.mark || item.detail) && <small>{item.mark ? 'ID ' + item.mark : item.detail}</small>}
                <span className="ui-select-check">{chosen.includes(item.id) && <Check size={14} />}</span>
              </button>
            ))}
            {!shown.length && <p>{items.length ? 'No matches' : 'Nobody else is here yet.'}</p>}
          </div>
        </div>
      )}
    </div>
  )
}
