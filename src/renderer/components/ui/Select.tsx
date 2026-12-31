import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode
} from 'react'
import { Check, ChevronDown, ChevronsUpDown, Search } from '../../lib/icons'
import { FloatingPortal, useFloatingPosition } from '../../lib/floatingLayer'
import '../../styles/select.css'
import '../../styles/composer-workspace.css'

export interface SelectOption<T extends string = string> {
  value: T
  label: ReactNode
  /** Text used for type-ahead when the label is not a plain string. */
  textValue?: string
  description?: ReactNode
  disabled?: boolean
  /** Consecutive options with the same group share one small heading. */
  group?: string
}

export interface SelectProps<T extends string = string> {
  value: T | '' | undefined | null
  onChange: (value: T) => void
  onOpenChange?: (open: boolean) => void
  options: readonly SelectOption<T>[]
  disabled?: boolean
  /** Shown when no option matches the value. */
  placeholder?: ReactNode
  id?: string
  ariaLabel?: string
  ariaLabelledBy?: string
  /** For a field with a problem: the message that describes it. */
  ariaDescribedBy?: string
  ariaInvalid?: boolean
  size?: 'default' | 'small'
  /**
   * `field` (default): the bordered settings control. `menu`: the app's main dropdown, as under the new-thread
   * composer: a borderless chip that opens the shared workspace menu, the chosen row checked on the right.
   * `quiet`: the value alone at the right of its row, with an up-down arrow.
   */
  variant?: 'field' | 'menu' | 'quiet'
  className?: string
  /** Custom trigger content for the selected option. */
  renderValue?: (option: SelectOption<T> | undefined) => ReactNode
  'data-testid'?: string
  title?: string
  /** With more options than this, typing in the open list filters it instead of jumping. */
  filterAfter?: number
  /** Which edge of the trigger the open list lines up with; `end` for a menu at the right of its row. */
  align?: 'start' | 'end'
}

const TYPEAHEAD_RESET_MS = 600

function optionText<T extends string>(option: SelectOption<T>): string {
  if (option.textValue !== undefined) return option.textValue
  return typeof option.label === 'string' || typeof option.label === 'number' ? String(option.label) : option.value
}

/**
 * Themed replacement for a native <select>. Focus stays on the trigger while
 * the list is open (select-only combobox pattern) and the list renders in a
 * portal so scroll containers never clip it.
 */
export function Select<T extends string = string>({
  value,
  onChange,
  onOpenChange,
  options,
  disabled,
  placeholder,
  id,
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  ariaInvalid,
  size = 'default',
  variant = 'field',
  className,
  renderValue,
  title,
  filterAfter,
  align = 'start',
  'data-testid': testId
}: SelectProps<T>) {
  const [open, setOpen] = useState(false)
  // A reply can insert options above the highlighted one while the menu is open.
  const [activeValue, setActiveValue] = useState<T>()
  const setActive = useCallback((index: number) => setActiveValue(options[index]?.value), [options])
  const [minWidth, setMinWidth] = useState(0)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const typeahead = useRef({ text: '', at: 0 })
  const filterable = filterAfter !== undefined && options.length > filterAfter
  const [query, setQuery] = useState('')
  const matches = useCallback(
    (option: SelectOption<T>, text: string) => !text || optionText(option).toLowerCase().includes(text.toLowerCase()),
    []
  )
  const shown = useMemo(
    () => options.map((option, index) => ({ option, index })).filter(({ option }) => !filterable || matches(option, query)),
    [filterable, matches, options, query]
  )
  const active = activeValue === undefined ? -1 : shown.find(({ option }) => option.value === activeValue)?.index ?? -1
  const baseId = useId()
  const listId = `${baseId}-list`
  const optionId = (index: number) => `${baseId}-opt-${index}`

  const selectedIndex = useMemo(
    () => (value === undefined || value === null ? -1 : options.findIndex((option) => option.value === value)),
    [options, value]
  )
  const selected = selectedIndex >= 0 ? options[selectedIndex] : undefined

  /** The first enabled shown option from `from` (an option index) in the direction of `step`. */
  const enabledIndex = useCallback(
    (from: number, step: 1 | -1, text = query): number => {
      for (let index = from; index >= 0 && index < options.length; index += step) {
        if (!options[index].disabled && (!filterable || matches(options[index], text))) return index
      }
      return -1
    },
    [filterable, matches, options, query]
  )

  const openList = useCallback(() => {
    if (disabled || options.length === 0) return
    setMinWidth(triggerRef.current?.offsetWidth ?? 0)
    setQuery('')
    setActive(selectedIndex >= 0 && !options[selectedIndex].disabled ? selectedIndex : enabledIndex(0, 1, ''))
    setOpen(true)
    onOpenChange?.(true)
  }, [disabled, enabledIndex, options, selectedIndex, onOpenChange, setActive])

  const close = useCallback(() => {
    setOpen(false)
    setActiveValue(undefined)
    setQuery('')
    onOpenChange?.(false)
  }, [onOpenChange])

  const commit = useCallback(
    (index: number) => {
      const option = options[index]
      if (!option || option.disabled) return
      close()
      triggerRef.current?.focus()
      if (option.value !== value) onChange(option.value)
    },
    [close, onChange, options, value]
  )

  useEffect(() => {
    if (disabled && open) close()
  }, [close, disabled, open])

  // Clicking anywhere outside the trigger and the list closes it.
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node
      if (triggerRef.current?.contains(target) || listRef.current?.contains(target)) return
      close()
    }
    const onBlur = () => close()
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [close, open])

  useLayoutEffect(() => {
    if (!open || active < 0) return
    const list = listRef.current
    const node = list?.querySelector<HTMLElement>(`[data-index="${active}"]`)
    if (!list || !node) return
    if (node.offsetTop < list.scrollTop) list.scrollTop = node.offsetTop - 4
    else if (node.offsetTop + node.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = node.offsetTop + node.offsetHeight - list.clientHeight + 4
    }
  }, [active, open])

  const floatingStyle = useFloatingPosition({
    open,
    anchorRef: triggerRef,
    contentRef: listRef,
    placement: align === 'end' ? 'below-end' : 'below-start',
    gap: 4,
    deps: [options.length, minWidth]
  })

  const matchTypeahead = (key: string): number => {
    const now = Date.now()
    const state = typeahead.current
    state.text = now - state.at > TYPEAHEAD_RESET_MS ? key : state.text + key
    state.at = now
    const query = state.text.toLowerCase()
    // Repeating one letter cycles through options starting with it.
    const repeated = query.length > 1 && [...query].every((char) => char === query[0])
    const needle = repeated ? query[0] : query
    const current = open ? active : selectedIndex
    const begin = repeated || query.length === 1 ? current + 1 : Math.max(current, 0)
    for (let offset = 0; offset < options.length; offset++) {
      const index = (begin + offset) % options.length
      const option = options[index]
      if (!option.disabled && optionText(option).toLowerCase().startsWith(needle)) return index
    }
    return -1
  }

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return
    const { key } = event
    if (!open) {
      if (key === 'Enter' || key === ' ' || key === 'ArrowDown' || key === 'ArrowUp') {
        event.preventDefault()
        openList()
        return
      }
      if (key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
        // Like a native select: typing on the closed control changes the value.
        const index = matchTypeahead(key)
        if (index >= 0 && options[index].value !== value) onChange(options[index].value)
      }
      return
    }

    switch (key) {
      case 'ArrowDown': {
        event.preventDefault()
        const next = enabledIndex(active + 1, 1)
        if (next >= 0) setActive(next)
        return
      }
      case 'ArrowUp': {
        event.preventDefault()
        const previous = enabledIndex(active - 1, -1)
        if (previous >= 0) setActive(previous)
        return
      }
      case 'Home':
      case 'PageUp':
        event.preventDefault()
        setActive(enabledIndex(0, 1))
        return
      case 'End':
      case 'PageDown':
        event.preventDefault()
        setActive(enabledIndex(options.length - 1, -1))
        return
      case 'Backspace':
        if (filterable && query) {
          event.preventDefault()
          const next = query.slice(0, -1)
          setQuery(next)
          setActive(enabledIndex(0, 1, next))
        }
        return
      case 'Enter':
        event.preventDefault()
        if (active >= 0) commit(active)
        else close()
        return
      case ' ':
        event.preventDefault()
        if (filterable && query) {
          const next = query + ' '
          setQuery(next)
          setActive(enabledIndex(0, 1, next))
          return
        }
        // A space inside a type-ahead run is part of the text.
        if (typeahead.current.text && Date.now() - typeahead.current.at < TYPEAHEAD_RESET_MS) {
          const index = matchTypeahead(' ')
          if (index >= 0) setActive(index)
        } else if (active >= 0) commit(active)
        return
      case 'Escape':
        event.preventDefault()
        // Keep dialogs and pages that close on Escape open.
        event.stopPropagation()
        close()
        return
      case 'Tab':
        close()
        return
      default:
        if (key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          if (filterable) {
            event.preventDefault()
            const next = query + key
            setQuery(next)
            setActive(enabledIndex(0, 1, next))
            return
          }
          const index = matchTypeahead(key)
          if (index >= 0) setActive(index)
        }
    }
  }

  const triggerContent = renderValue
    ? renderValue(selected)
    : selected
      ? selected.label
      : placeholder

  const menu = variant === 'menu'
  const classes = menu ? ['new-thread-chip', 'ui-select-chip'] : ['ui-select']
  if (variant === 'quiet') classes.push('quiet')
  if (size === 'small') classes.push('small')
  if (open) classes.push('open')
  if (className) classes.push(className)

  let lastGroup: string | undefined
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        id={id}
        role="combobox"
        className={classes.join(' ')}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && active >= 0 ? optionId(active) : undefined}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        aria-invalid={ariaInvalid || undefined}
        disabled={disabled}
        title={title}
        value={value ?? ''}
        data-value={value ?? ''}
        data-testid={testId}
        onClick={() => (open ? close() : openList())}
        onKeyDown={onKeyDown}
      >
        <span className={`ui-select-value${selected || renderValue ? '' : ' placeholder'}`}>{triggerContent}</span>
        {variant === 'quiet'
          ? <ChevronsUpDown size={13} className="ui-select-chevron" aria-hidden="true" />
          : <ChevronDown size={14} strokeWidth={2} className="ui-select-chevron" aria-hidden="true" />}
      </button>
      {open && (
        <FloatingPortal>
          <div
            ref={listRef}
            id={listId}
            role="listbox"
            className={menu ? 'composer-workspace-menu ui-select-menu scrollbar-ultra-thin' : 'ui-select-list'}
            aria-label={ariaLabel}
            aria-labelledby={ariaLabel ? undefined : ariaLabelledBy ?? id}
            tabIndex={-1}
            style={{ ...floatingStyle, minWidth }}
            // Keep focus on the trigger so the keyboard keeps working.
            onMouseDown={(event) => event.preventDefault()}
          >
            {filterable && (
              <div className="ui-select-filter" role="presentation" data-empty={query ? undefined : true}>
                <Search size={13} strokeWidth={2} aria-hidden="true" />
                <span>{query || 'Type to filter'}</span>
              </div>
            )}
            {filterable && shown.length === 0 && <div className="ui-select-empty" role="presentation">No matches</div>}
            {shown.map(({ option, index }) => {
              const header = option.group !== undefined && option.group !== lastGroup ? option.group : undefined
              const separated = option.group === undefined && lastGroup !== undefined
              lastGroup = option.group
              const isSelected = index === selectedIndex
              return (
                <div key={`${option.value}:${index}`} role="presentation">
                  {header !== undefined && (
                    <div className="ui-select-group" role="presentation">
                      {header}
                    </div>
                  )}
                  {separated && <div className="ui-select-separator" role="presentation" />}
                  <div
                    id={optionId(index)}
                    role="option"
                    data-index={index}
                    data-value={option.value}
                    aria-selected={isSelected}
                    aria-disabled={option.disabled || undefined}
                    className={`ui-select-option${menu ? ' composer-workspace-menu-item' : ''}${index === active ? ' active' : ''}${isSelected ? ' selected' : ''}${option.disabled ? ' disabled' : ''}`}
                    onMouseMove={() => {
                      if (!option.disabled && index !== active) setActive(index)
                    }}
                    onClick={() => commit(index)}
                  >
                    {menu ? null : (
                      <span className="ui-select-check" aria-hidden="true">
                        {isSelected && <Check size={14} strokeWidth={2} />}
                      </span>
                    )}
                    <span className="ui-select-option-text">
                      <span className="ui-select-option-label">{option.label}</span>
                      {option.description && <span className="ui-select-option-desc">{option.description}</span>}
                    </span>
                    {menu && isSelected ? <Check size={14} className="composer-workspace-menu-check" aria-hidden="true" /> : null}
                  </div>
                </div>
              )
            })}
          </div>
        </FloatingPortal>
      )}
    </>
  )
}
