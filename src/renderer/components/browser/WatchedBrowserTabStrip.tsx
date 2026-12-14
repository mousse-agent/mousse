import { useEffect, useRef, type KeyboardEvent } from 'react'
import { Globe, Plus, X } from '../../lib/icons'
import type { WatchedBrowserTab, WatchedBrowserTabOperation } from '../../../shared/browser/watched'
import './watchedBrowserTabs.css'

/**
 * The tabs of a browser without a window, as its host lists them, with the computer they run on. Show, New and Close
 * appear only for the operations the host offers this view (`offeredTabOperations`); with none, the list is read-only.
 * Nothing here changes a tab by itself: a tab leaves the list once the host answers that it closed.
 *
 * Keyboard: one stop for the list (the shown tab); Left and Right, Home and End move between tabs, Enter or Space shows
 * the focused one, Delete closes it. New stays in view however many tabs there are.
 */
export function WatchedBrowserTabStrip({ host, tabs, activeId, operations, busy, onShow, onNew, onClose }: {
  /** Where the pages run, in a few words ("This computer", a computer's name). */
  host: string
  tabs: readonly WatchedBrowserTab[]
  activeId: string | undefined
  operations: ReadonlySet<WatchedBrowserTabOperation>
  busy: boolean
  onShow(tabId: string): void
  onNew(): void
  onClose(tabId: string): void
}) {
  const canShow = operations.has('show')
  const canClose = operations.has('close')
  const canNew = operations.has('new')
  const list = useRef<HTMLDivElement>(null)
  const focusable = tabs.some((tab) => tab.id === activeId) ? activeId : tabs[0]?.id
  // The shown tab stays in view.
  useEffect(() => {
    const shown = list.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
    shown?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [activeId, tabs.length])
  const onKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const tab = tabs[index]!
    const move = (to: number) => {
      event.preventDefault()
      list.current?.querySelectorAll<HTMLElement>('[role="tab"]')[(to + tabs.length) % tabs.length]?.focus()
    }
    if (event.key === 'ArrowRight') move(index + 1)
    else if (event.key === 'ArrowLeft') move(index - 1)
    else if (event.key === 'Home') move(0)
    else if (event.key === 'End') move(tabs.length - 1)
    else if (event.key === 'Delete' && canClose && !busy) {
      event.preventDefault()
      onClose(tab.id)
    }
  }
  return <div className="watched-browser-tabs">
    <span className="watched-browser-tabs-host" title={`These pages run on ${host}`}>{host}</span>
    <div ref={list} className="watched-browser-tabs-list" role="tablist" aria-label={`Tabs on ${host}`}>
      {tabs.map((tab, index) => {
        const name = tab.title || tab.url || 'New tab'
        const active = tab.id === activeId
        return <span key={tab.id} className={`watched-browser-tab${active ? ' is-active' : ''}`}>
          <button type="button" role="tab" aria-selected={active} title={tab.url || name} tabIndex={tab.id === focusable ? 0 : -1}
            aria-disabled={!canShow || busy || undefined} onKeyDown={(event) => onKey(event, index)}
            onClick={() => { if (!active && canShow && !busy) onShow(tab.id) }}>
            <Globe size={12} aria-hidden /><span>{name}</span>
          </button>
          {canClose && <button type="button" className="watched-browser-tab-close" aria-label={`Close ${name}`} title="Close tab" tabIndex={-1} disabled={busy}
            onClick={() => onClose(tab.id)}><X size={12} aria-hidden /></button>}
        </span>
      })}
    </div>
    {canNew && (tabs.length
      ? <button type="button" className="watched-browser-tab-new" aria-label={`New tab on ${host}`} title="New tab" disabled={busy} onClick={onNew}><Plus size={14} aria-hidden /></button>
      : <button type="button" className="watched-browser-tab-open" disabled={busy} onClick={onNew}>Open tab</button>)}
  </div>
}
