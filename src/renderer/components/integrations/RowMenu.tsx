import { Fragment, useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { MoreHorizontal, type IconComponent } from '../../lib/icons'
import { FloatingPortal, useFloatingPosition, type FloatingPlacement } from '../../lib/floatingLayer'
import './rowMenu.css'

export interface RowMenuItem {
  label: string
  onSelect: () => void
  disabled?: boolean
  danger?: boolean
  /** Tooltip, e.g. why the item is disabled. */
  title?: string
  /** `data-action` on the item, for tests and scripted checks. */
  action?: string
  /** A fuller name for assistive tech, when the label leaves out what the item acts on. */
  ariaLabel?: string
  /** `data-testid` on the item. */
  testId?: string
  /** A second, quieter line under the label: what the item does, or what it needs first. */
  detail?: string
  icon?: IconComponent
  /** A line above it sets it apart from the items before. */
  separated?: boolean
  /** The one chosen last time: marked, and the one Enter takes as the menu opens. */
  chosen?: boolean
}

/**
 * Overflow menu for a row's secondary actions. Choosing an item puts focus back on the button first, so a dialog the
 * item opens returns focus there when it closes. `icon` replaces the "more" icon, and the label is then its tooltip. `buttonClassName` replaces the settings icon button's look, `menuClassName` adds to the menu's, and
 * `trigger` replaces the "more" icon with visible content (a text button such as "Add device"). `placement` is where the
 * menu opens: under the button's end by default, under its start for a trigger at a list's left edge; `within`, the
 * element around the button it stays inside (it closes once the button is scrolled out of it). `head` stands above the
 * items (a message's quick reactions) and moves the focus between its own buttons; Up and Down past them reach the items.
 */
export function RowMenu({ label, items, disabled, buttonClassName = 'settings-icon-btn', iconSize = 14, icon: Icon, trigger, placement = 'below-end', within, head, menuClassName }: {
  label: string
  items: RowMenuItem[]
  disabled?: boolean
  buttonClassName?: string
  iconSize?: number
  icon?: IconComponent
  trigger?: ReactNode
  placement?: FloatingPlacement
  within?: string
  head?: (close: () => void) => ReactNode
  menuClassName?: string
}) {
  const [open, setOpen] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const headRef = useRef<HTMLDivElement>(null)
  const dismiss = useCallback(() => setOpen(false), [])
  // Beside the button, it is also clear of the edge of what the button is in.
  const style = useFloatingPosition({ open, anchorRef: buttonRef, contentRef: panelRef, placement, gap: placement === 'beside' ? 10 : 4, within, onAnchorGone: dismiss })
  const close = () => { setOpen(false); buttonRef.current?.focus() }

  /** Up and Down go round the items, the head's first button one stop among them. */
  const move = (event: KeyboardEvent | ReactKeyboardEvent) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const inHead = (element: Element | null) => Boolean(headRef.current?.contains(element))
    const buttons = [...(panelRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])].filter((button, index) => !index || !inHead(button))
    if (!buttons.length) return
    event.preventDefault()
    const index = inHead(document.activeElement) ? 0 : buttons.indexOf(document.activeElement as HTMLButtonElement)
    const next = event.key === 'ArrowDown' ? (index + 1) % buttons.length : (index - 1 + buttons.length) % buttons.length
    buttons[next]?.focus()
  }

  // Hidden until it has its place, it can't take focus before.
  const placed = open && style.visibility === 'visible'
  useEffect(() => {
    if (!placed) return
    const first = (selector: string) => panelRef.current?.querySelector<HTMLButtonElement>(selector)
    ;(first('button[data-chosen]:not(:disabled)') ?? first('button:not(:disabled)'))?.focus()
  }, [placed])

  useEffect(() => {
    if (!open) return
    const pointer = (event: MouseEvent) => {
      const target = event.target as Node
      if (!buttonRef.current?.contains(target) && !panelRef.current?.contains(target)) setOpen(false)
    }
    // Capture so a surrounding dialog does not also treat Escape as "close".
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation()
        close()
      } else if (!headRef.current?.contains(document.activeElement)) move(event)
    }
    document.addEventListener('mousedown', pointer)
    window.addEventListener('keydown', key, true)
    return () => {
      document.removeEventListener('mousedown', pointer)
      window.removeEventListener('keydown', key, true)
    }
  }, [open])

  return <>
    <button
      ref={buttonRef}
      type="button"
      className={`${buttonClassName} row-menu-btn`}
      aria-label={trigger ? undefined : label}
      title={trigger ? undefined : Icon ? label : 'More actions'}
      aria-haspopup="menu"
      aria-expanded={open}
      disabled={disabled}
      onClick={() => setOpen((value) => !value)}
    >
      {trigger ?? (Icon ? <Icon size={iconSize} aria-hidden="true" /> : <MoreHorizontal size={iconSize} aria-hidden="true" />)}
    </button>
    {open && <FloatingPortal>
      <div ref={panelRef} className={`row-menu${menuClassName ? ` ${menuClassName}` : ''}`} role="menu" aria-label={label} style={style}>
        {head && <div ref={headRef} className="row-menu-head" onKeyDown={(event) => { if (!event.defaultPrevented) move(event) }}>{head(close)}</div>}
        {items.map((item) => <Fragment key={item.label}>{item.separated && <div className="row-menu-line" role="separator" />}<button
          type="button"
          role="menuitem"
          className={`row-menu-item${item.danger ? ' danger' : ''}${item.detail ? ' has-detail' : ''}${item.icon ? ' has-icon' : ''}`}
          // An item with a detail line stays focusable while unavailable, so its need is read out.
          disabled={item.disabled && !item.detail}
          aria-disabled={item.disabled && item.detail ? true : undefined}
          title={item.title}
          data-action={item.action}
          data-testid={item.testId}
          data-chosen={item.chosen || undefined}
          aria-label={item.ariaLabel}
          onClick={() => { if (item.disabled) return; close(); item.onSelect() }}
        >{item.detail ? <>{item.icon && <item.icon size={14} aria-hidden="true" />}<span className="row-menu-item-label">{item.label}</span><span className="row-menu-item-detail">{item.detail}</span></> : item.icon ? <><item.icon size={14} aria-hidden="true" />{item.label}</> : item.label}</button></Fragment>)}
      </div>
    </FloatingPortal>}
  </>
}
