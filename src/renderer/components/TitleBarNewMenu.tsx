import { createPortal } from 'react-dom'
import { useEffect, useId, useRef, useState, type FocusEvent as ReactFocusEvent, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { Edit, FolderPlus, MessageSquarePlus, Zap, type LucideIcon } from '../lib/icons'
import { formatBinding, type CommandId } from '../../shared/commands'
import { useCommandBindings } from '../commands/commandRegistry'
import { menuItems, useMenuKeyboard } from '../hooks/useMenuKeyboard'
import { runWithToast } from '../lib/actionToast'
import { FloatingPortal, useFloatingPosition } from '../lib/floatingLayer'
import { createAndSelectQuickChat, createAndSelectThread } from '../lib/threadActions'
import { useAppStore } from '../stores/appStore'
import { IconButton } from './IconButton'
import { NewThreadPicker } from './NewThreadPicker'
import '../styles/composer-workspace.css'

/** How long the pointer rests on the pencil before the menu opens: passing over it shows nothing. */
export const MENU_OPEN_DELAY_MS = 300
/** How long the menu stays once the pointer is off the pencil and the menu, so the way between them keeps it open. */
export const MENU_CLOSE_DELAY_MS = 200
/** A press this long opens the menu, and its release starts nothing. */
export const LONG_PRESS_MS = 450

/** Hover closes with the pointer; the keyboard and a long press keep the menu until a pick, Escape or a click away. */
type OpenedBy = 'hover' | 'keyboard' | 'press'

interface NewItem {
  label: string
  icon: LucideIcon
  /** The command whose key the row shows. */
  command: CommandId
  run: () => void
}

/** Keyboard focus, not the focus a click gives. */
function focusVisible(element: Element): boolean {
  try {
    return element.matches(':focus-visible')
  } catch {
    return true
  }
}

/**
 * The title bar's pencil: a click starts a thread (the project picker, or a thread at once with no projects). Resting
 * the pointer on it, keyboard focus or a long press shows the ways to start something: Thread, Quick chat and New
 * project…. The same on every sidebar tab.
 */
export function TitleBarNewMenu() {
  const [openedBy, setOpenedBy] = useState<OpenedBy | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuId = useId()
  const hoverTimer = useRef<number | undefined>(undefined)
  const pressTimer = useRef<number | undefined>(undefined)
  // A long press opened the menu: the click its release makes starts nothing.
  const longPressed = useRef(false)
  // The pencil gets focus back after Escape; that focus must not open the menu again.
  const refocusing = useRef(false)
  // Which row the keyboard lands on once the menu is placed.
  const focusOnOpen = useRef<'first' | 'last' | null>(null)
  const open = openedBy !== null
  const style = useFloatingPosition({ open, anchorRef: triggerRef, contentRef: menuRef, placement: 'below-start', gap: 4 })
  const bindings = useCommandBindings()
  const platform = useAppStore((state) => state.appInfo?.platform) ?? ''

  const clearHover = () => {
    window.clearTimeout(hoverTimer.current)
    hoverTimer.current = undefined
  }
  const clearPress = () => {
    window.clearTimeout(pressTimer.current)
    pressTimer.current = undefined
  }
  const close = (refocus = false) => {
    clearHover()
    clearPress()
    setOpenedBy(null)
    if (refocus) {
      refocusing.current = true
      triggerRef.current?.focus({ preventScroll: true })
      refocusing.current = false
    }
  }
  const openWith = (by: OpenedBy) => {
    clearHover()
    // Hover never downgrades a menu the keyboard or a press opened.
    setOpenedBy((current) => (current && by === 'hover' ? current : by))
  }

  useEffect(() => {
    // Switching apps closes the menu, and a pending hover or press does not open it in a window in the background.
    const leave = () => {
      window.clearTimeout(hoverTimer.current)
      window.clearTimeout(pressTimer.current)
      hoverTimer.current = pressTimer.current = undefined
      setOpenedBy(null)
    }
    window.addEventListener('blur', leave)
    return () => {
      window.removeEventListener('blur', leave)
      window.clearTimeout(hoverTimer.current)
      window.clearTimeout(pressTimer.current)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    const dismiss = () => {
      window.clearTimeout(hoverTimer.current)
      window.clearTimeout(pressTimer.current)
      hoverTimer.current = pressTimer.current = undefined
      setOpenedBy(null)
    }
    const outside = (event: PointerEvent) => {
      const target = event.target as Node
      if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return
      dismiss()
    }
    // Escape closes it while focus is elsewhere (the composer); the pencil and the menu handle their own.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || menuRef.current?.contains(event.target as Node | null)) return
      event.preventDefault()
      dismiss()
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [open])

  useEffect(() => {
    if (!open || style.visibility !== 'visible' || !focusOnOpen.current) return
    const items = menuItems(menuRef.current)
    ;(focusOnOpen.current === 'first' ? items[0] : items[items.length - 1])?.focus()
    focusOnOpen.current = null
  }, [open, style.visibility])

  const startThread = () => {
    if (useAppStore.getState().projects.length > 0) setPickerOpen(true)
    else void runWithToast('start a thread', createAndSelectThread, { retry: true })
  }
  const items: NewItem[] = [
    { label: 'Thread', icon: MessageSquarePlus, command: 'thread.new', run: startThread },
    { label: 'Quick chat', icon: Zap, command: 'thread.quickChat', run: () => void runWithToast('start a quick chat', createAndSelectQuickChat, { retry: true }) },
    { label: 'New project…', icon: FolderPlus, command: 'project.open', run: () => useAppStore.getState().setNewProjectOpen(true) }
  ]
  const pick = (item: NewItem) => {
    close()
    item.run()
  }

  const hoverIn = (event: ReactPointerEvent) => {
    if (event.pointerType !== 'mouse') return
    clearHover()
    if (!open) hoverTimer.current = window.setTimeout(() => openWith('hover'), MENU_OPEN_DELAY_MS)
  }
  const hoverOut = (event: ReactPointerEvent) => {
    if (event.pointerType !== 'mouse') return
    clearHover()
    if (openedBy === 'hover') hoverTimer.current = window.setTimeout(() => setOpenedBy((current) => (current === 'hover' ? null : current)), MENU_CLOSE_DELAY_MS)
  }
  // Focus leaving both the pencil and the menu closes a menu the keyboard opened.
  const blurOut = (event: ReactFocusEvent) => {
    const next = event.relatedTarget as Node | null
    if (next && (menuRef.current?.contains(next) || triggerRef.current?.contains(next))) return
    if (openedBy === 'keyboard') close()
  }

  const onMenuKeyDown = useMenuKeyboard(menuRef, () => close(true))
  const onTriggerKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      focusOnOpen.current = event.key === 'ArrowDown' ? 'first' : 'last'
      if (open && style.visibility === 'visible') {
        const rows = menuItems(menuRef.current)
        ;(event.key === 'ArrowDown' ? rows[0] : rows[rows.length - 1])?.focus()
        focusOnOpen.current = null
      }
      setOpenedBy('keyboard')
    } else if (event.key === 'Escape' && open) {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  }

  return (
    <>
      <IconButton
        ref={triggerRef}
        icon={Edit}
        label="New thread"
        // The menu names every way to start something with its key; a tooltip would sit on top of it.
        title={undefined}
        variant="titlebar"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onPointerEnter={hoverIn}
        onPointerLeave={(event) => {
          clearPress()
          hoverOut(event)
        }}
        onPointerDown={(event) => {
          if (event.button !== 0) return
          longPressed.current = false
          clearPress()
          pressTimer.current = window.setTimeout(() => {
            pressTimer.current = undefined
            longPressed.current = true
            openWith('press')
            // The press ends wherever the pointer is let go. The click that release makes on the pencil comes first and
            // starts nothing; after it, a click or a key on the pencil starts a thread again.
            const released = () => {
              window.removeEventListener('pointerup', released, true)
              window.removeEventListener('pointercancel', released, true)
              window.setTimeout(() => { longPressed.current = false })
            }
            window.addEventListener('pointerup', released, true)
            window.addEventListener('pointercancel', released, true)
          }, LONG_PRESS_MS)
        }}
        onPointerUp={clearPress}
        onPointerCancel={clearPress}
        // A touch held down asks for the menu, not the system's own.
        onContextMenu={(event) => { if (longPressed.current || pressTimer.current !== undefined) event.preventDefault() }}
        onFocus={(event) => {
          // Only focus the keyboard moved here from another control: not the window coming back to the front.
          if (refocusing.current || open || event.relatedTarget === null || !focusVisible(event.currentTarget)) return
          openWith('keyboard')
        }}
        onBlur={blurOut}
        onKeyDown={onTriggerKeyDown}
        onClick={() => {
          clearPress()
          if (longPressed.current) {
            longPressed.current = false
            return
          }
          close()
          startThread()
        }}
      />
      {open && (
        <FloatingPortal>
          <div
            ref={menuRef}
            id={menuId}
            className="composer-workspace-menu composer-workspace-menu-fit"
            role="menu"
            aria-label="New"
            style={style}
            onKeyDown={onMenuKeyDown}
            onBlur={blurOut}
            onPointerEnter={(event) => { if (event.pointerType === 'mouse') clearHover() }}
            onPointerLeave={hoverOut}
          >
            {items.map((item) => {
              const binding = bindings[item.command]
              const keys = binding ? formatBinding(binding, platform) : ''
              return (
                <button
                  key={item.command}
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className="composer-workspace-menu-item"
                  onClick={() => pick(item)}
                >
                  <item.icon size={14} aria-hidden="true" />
                  <span>{item.label}</span>
                  {keys && <span className="composer-workspace-menu-hint composer-workspace-menu-note">{keys}</span>}
                </button>
              )
            })}
          </div>
        </FloatingPortal>
      )}
      {/* Outside the title bar, whose drag area, user-select and theme rules are not the picker's. */}
      {pickerOpen && createPortal(<NewThreadPicker open onClose={() => setPickerOpen(false)} />, document.body)}
    </>
  )
}
