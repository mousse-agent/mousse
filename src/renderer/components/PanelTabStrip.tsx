import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { CircleX, Plus, RotateCcwArrow, SquareX, X, type Globe } from '../lib/icons'
import { focusInitialMenuItem, useMenuKeyboard } from '../hooks/useMenuKeyboard'

/**
 * One tab of the app panel's strip, for any target (a thread's surfaces, a bot's views and pages). The strip itself
 * knows nothing of either: what a tab is, and what choosing or closing it does, come from the target.
 */
export interface PanelStripTab {
  key: string
  label: string
  /** A second, quieter part of the name (a terminal's computer). */
  detail?: string
  /** The tooltip, when more than the label. */
  title?: string
  icon: typeof Globe
  /** A picture in place of the icon: the site's own, as a `data:` address. */
  image?: string
  selected: boolean
  closable: boolean
  /** Delete closes it from the keyboard (a file, a document): a terminal or a page is never closed by a stray key. */
  closesWithDelete?: boolean
  /**
   * The keys only move focus to it; Enter or a click chooses it (a shared page, whose Show asks its host and changes
   * the page the agent follows: not one per arrow press).
   */
  manual?: boolean
  /** Choosing it does nothing now (its host does not offer it, or is busy): still listed, still closable. */
  disabled?: boolean
  /** Unsaved edits: a dot after the name. */
  dirty?: boolean
  /** Background agent activity on this tab: a small status dot beside its name. */
  activity?: 'working' | 'asked'
  /** Who has the page: "You" or the bot's name. */
  owner?: string
  /** Extra classes of the tab (`is-browser`, `is-side-chat`). */
  className?: string
  /** Drawn after the name, inside the tab (a Markdown file's read-aloud controls). */
  extra?: ReactNode
  onDragStart?: (event: DragEvent<HTMLButtonElement>) => void
}

/**
 * The panel's tab strip, the same for every target: arrows, Home and End move between tabs and show the one reached;
 * Delete closes a file or document; a middle click closes any closable tab; focus in a closed tab moves to the tab shown
 * next once it is gone (a close the target must confirm first included); + opens the target's menu, which Escape, a
 * press outside or a window resize dismisses.
 */
export function PanelTabStrip<T extends PanelStripTab>({ tabs, label, onSelect, onClose, onCloseAll, onCloseOthers, onReopen, menu, className, active = true }: {
  tabs: readonly T[]
  /** The strip's accessible name. */
  label: string
  onSelect(tab: T): void
  onClose(tab: T): void
  /** Closes every tab. With it, a tab has a right-click menu. */
  onCloseAll?: () => void
  /** Closes every tab but this one. */
  onCloseOthers?: (tab: T) => void
  /** Opens the tab closed last again; absent while there is none. */
  onReopen?: () => void
  /** The + menu's rows; `close` dismisses the menu. None: no + button. */
  menu?: (close: () => void) => ReactNode
  className?: string
  /** False while the panel is closed or hidden: an open menu goes with it. */
  active?: boolean
}) {
  const [openMenu, setOpenMenu] = useState<'add' | 'tab' | null>(null)
  const [menuPosition, setMenuPosition] = useState({ top: 0, left: 0 })
  const menuAnchor = useRef<HTMLElement | null>(null)
  /** The tab whose menu is open. */
  const menuTabKey = useRef<string | null>(null)
  const addRef = useRef<HTMLDivElement>(null)
  const stripRef = useRef<HTMLElement>(null)
  // The tab being closed while focus was in it: once it is gone, focus goes to the tab shown next.
  const closingKey = useRef<string | null>(null)
  const addButtonRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const closeMenu = useCallback(() => {
    setOpenMenu(null)
    menuAnchor.current?.focus()
  }, [])
  const onMenuKeyDown = useMenuKeyboard(menuRef, closeMenu)
  // The panel closing (from the keyboard too) or giving way to another target takes the menu with it.
  useEffect(() => { if (!active) setOpenMenu(null) }, [active])

  useEffect(() => {
    if (!openMenu) return
    const dismiss = (event: PointerEvent) => {
      if (!addRef.current?.contains(event.target as Node) && !menuRef.current?.contains(event.target as Node)) setOpenMenu(null)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeMenu()
    }
    const onResize = () => setOpenMenu(null)
    window.addEventListener('pointerdown', dismiss)
    window.addEventListener('keydown', onKey)
    window.addEventListener('resize', onResize)
    focusInitialMenuItem(menuRef.current)
    return () => {
      window.removeEventListener('pointerdown', dismiss)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onResize)
    }
  }, [openMenu, closeMenu])

  const openTabMenu = (key: string, anchor: HTMLElement, x: number, y: number) => {
    menuTabKey.current = key
    menuAnchor.current = anchor
    setMenuPosition({ top: Math.max(8, Math.min(y, window.innerHeight - 176)), left: Math.max(8, Math.min(x, window.innerWidth - 200)) })
    setOpenMenu('tab')
  }

  const tabSelect = (key: string) =>
    [...(stripRef.current?.querySelectorAll<HTMLElement>('[data-tab-key]') ?? [])]
      .find((element) => element.dataset.tabKey === key)?.querySelector<HTMLButtonElement>('.main-view-tab-select')
  const activeKey = tabs.find((tab) => tab.selected)?.key
  const closeFocused = (tab: T) => {
    closingKey.current = tab.key
    onClose(tab)
  }
  /** Runs a menu row on the tab the menu opened on, which may have closed by itself meanwhile. */
  const onMenuTab = (run: (tab: T) => void) => {
    closeMenu()
    const tab = tabs.find((entry) => entry.key === menuTabKey.current)
    if (tab?.closable) run(tab)
  }
  const itemKeys = tabs.map((tab) => tab.key).join('\n')

  useLayoutEffect(() => {
    const key = closingKey.current
    if (!key || itemKeys.split('\n').includes(key)) return
    closingKey.current = null
    // A close the target answered later: focus moves only if it is still lost (the closed tab took it), never from
    // wherever the person went meanwhile (a draft).
    const focused = document.activeElement
    if (focused && focused !== document.body && !stripRef.current?.contains(focused)) return
    const next = activeKey ? tabSelect(activeKey) : undefined
    if (next) next.focus()
    else stripRef.current?.focus()
  }, [itemKeys, activeKey])

  // Keep the shown tab in view (an applet opened from the transcript) by scrolling the strip only, without moving focus.
  useEffect(() => {
    const strip = stripRef.current
    const tab = activeKey ? tabSelect(activeKey)?.parentElement : undefined
    if (!strip || !tab) return
    const outer = strip.getBoundingClientRect()
    const inner = tab.getBoundingClientRect()
    if (inner.left < outer.left) strip.scrollLeft -= outer.left - inner.left
    else if (inner.right > outer.right) strip.scrollLeft += inner.right - outer.right
  }, [activeKey])

  const onTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    if (onCloseAll && tabs[index]!.closable && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
      event.preventDefault()
      const bounds = event.currentTarget.getBoundingClientRect()
      openTabMenu(tabs[index]!.key, event.currentTarget, bounds.left, bounds.bottom + 4)
      return
    }
    const last = tabs.length - 1
    const target = event.key === 'ArrowRight' ? (index === last ? 0 : index + 1)
      : event.key === 'ArrowLeft' ? (index === 0 ? last : index - 1)
      : event.key === 'Home' ? 0
      : event.key === 'End' ? last
      : null
    if (target !== null) {
      event.preventDefault()
      const tab = tabs[target]!
      closingKey.current = null
      if (!tab.disabled && !tab.manual) onSelect(tab)
      tabSelect(tab.key)?.focus()
    } else if (event.key === 'Delete' && tabs[index]!.closable && tabs[index]!.closesWithDelete) {
      event.preventDefault()
      closeFocused(tabs[index]!)
    }
  }

  if (tabs.length === 0) return null

  return (
    <div className="header">
    <nav ref={stripRef} className={`main-view-tabs${className ? ` ${className}` : ''}`} aria-label={label} tabIndex={-1}
      // Focus leaving the strip ends a pending close's claim on it: a close cancelled or answered much later moves nothing.
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) closingKey.current = null }}>
      {tabs.map((tab, index) => {
        const Icon = tab.icon
        const name = tab.detail ? `${tab.label} · ${tab.detail}` : tab.label
        return (
          <div
            key={tab.key}
            className={`main-view-tab${tab.selected ? ' active' : ''}${tab.className ? ` ${tab.className}` : ''}`}
            data-tab-key={tab.key}
            // Middle-click closes a tab; stopping the press keeps Chromium's autoscroll away.
            onMouseDown={tab.closable ? (event) => { if (event.button === 1) event.preventDefault() } : undefined}
            onAuxClick={tab.closable ? (event) => { if (event.button === 1) onClose(tab) } : undefined}
            onContextMenu={onCloseAll && tab.closable ? (event) => {
              const anchor = tabSelect(tab.key)
              if (!anchor) return
              event.preventDefault()
              event.stopPropagation()
              openTabMenu(tab.key, anchor, event.clientX, event.clientY)
            } : undefined}
          >
            <button
              type="button"
              className="main-view-tab-select"
              aria-current={tab.selected ? 'page' : undefined}
              aria-disabled={tab.disabled || undefined}
              aria-label={tab.detail ? name : undefined}
              aria-haspopup={onCloseAll && tab.closable ? 'menu' : undefined}
              title={tab.title ?? tab.label}
              draggable={Boolean(tab.onDragStart)}
              onDragStart={tab.onDragStart}
              onClick={() => { closingKey.current = null; if (!tab.disabled) onSelect(tab) }}
              onKeyDown={(event) => onTabKeyDown(event, index)}
            >
              {tab.image
                ? <img src={tab.image} alt="" width={14} height={14} draggable={false} className="main-view-tab-icon main-view-tab-image" />
                : <Icon size={14} strokeWidth={2} className="main-view-tab-icon" />}
              <span className="main-view-tab-label">{tab.label}{tab.dirty ? ' •' : ''}</span>
              {tab.activity && <span className={`main-view-tab-activity is-${tab.activity}`} aria-hidden="true" />}
              {tab.detail && <span className="main-view-tab-detail">{tab.detail}</span>}
              {tab.owner && <span className="main-view-tab-owner">{tab.owner}</span>}
            </button>
            {tab.extra}
            {tab.closable && (
              <button
                type="button"
                className="main-view-tab-close"
                aria-label={`Close ${name}`}
                onClick={(event) => {
                  // Focus in the tab (its close button pressed by keyboard, or clicked) moves to the tab shown next.
                  if (event.currentTarget.closest('.main-view-tab')?.contains(document.activeElement)) closeFocused(tab)
                  else onClose(tab)
                }}
              >
                <X size={12} strokeWidth={2} />
              </button>
            )}
          </div>
        )
      })}
      {menu && <div className="main-view-tab-add-wrap" ref={addRef}>
        <button
          ref={addButtonRef}
          type="button"
          className="main-view-tab-add"
          aria-label="Add panel"
          title="Add panel"
          aria-haspopup="menu"
          aria-expanded={openMenu === 'add'}
          onClick={() => {
            const bounds = addRef.current?.getBoundingClientRect()
            if (bounds) setMenuPosition({
              top: bounds.bottom + 6,
              left: Math.max(8, Math.min(bounds.left, window.innerWidth - 248))
            })
            menuAnchor.current = addButtonRef.current
            setOpenMenu((open) => open === 'add' ? null : 'add')
          }}
        >
          <Plus size={14} strokeWidth={2} />
        </button>
      </div>}
      {openMenu && createPortal(
        <div ref={menuRef} className="surface-menu-popover" role="menu" aria-label={openMenu === 'add' ? 'Add panel' : 'Panel tab actions'}
          style={{ position: 'fixed', ...menuPosition, ...(openMenu === 'tab' ? { minWidth: 180 } : {}) }} onKeyDown={onMenuKeyDown}>
          {openMenu === 'add' ? menu?.(() => setOpenMenu(null)) : <>
            <button type="button" role="menuitem" className="surface-menu-row" onClick={() => onMenuTab(closeFocused)}>
              <span className="surface-menu-row-label"><X size={16} strokeWidth={1.8} />Close tab</span>
            </button>
            {onCloseOthers && tabs.length > 1 && <button type="button" role="menuitem" className="surface-menu-row" onClick={() => onMenuTab(onCloseOthers)}>
              <span className="surface-menu-row-label"><CircleX size={16} strokeWidth={1.8} />Close others</span>
            </button>}
            <button type="button" role="menuitem" className="surface-menu-row" onClick={() => { closeMenu(); onCloseAll?.() }}>
              <span className="surface-menu-row-label"><SquareX size={16} strokeWidth={1.8} />Close all</span>
            </button>
            {onReopen && <>
              <div className="surface-menu-separator" role="separator" />
              <button type="button" role="menuitem" className="surface-menu-row" onClick={() => { closeMenu(); onReopen() }}>
                <span className="surface-menu-row-label"><RotateCcwArrow size={16} strokeWidth={1.8} />Reopen closed tab</span>
              </button>
            </>}
          </>}
        </div>,
        document.body
      )}
    </nav>
    </div>
  )
}
