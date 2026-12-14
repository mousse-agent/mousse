import { Globe, Plus, X } from '../../lib/icons'
import type { WatchedBrowserTab, WatchedBrowserTabOperation } from '../../../shared/browser/watched'
import './watchedBrowserTabs.css'

/**
 * The tabs of a browser without a window, as its host lists them, with the computer they run on. Show, New and Close
 * appear only for the operations the host offers this view (`offeredTabOperations`); with none, the list is read-only.
 * Nothing here changes a tab by itself: a tab leaves the list once the host answers that it closed.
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
  return <div className="watched-browser-tabs" role="tablist" aria-label={`Tabs on ${host}`}>
    <span className="watched-browser-tabs-host" title={`These pages run on ${host}`}>{host}</span>
    {tabs.map((tab) => {
      const name = tab.title || tab.url || 'New tab'
      const active = tab.id === activeId
      return <span key={tab.id} className={`watched-browser-tab${active ? ' is-active' : ''}`}>
        <button type="button" role="tab" aria-selected={active} title={tab.url || name} disabled={!canShow || busy}
          onClick={() => { if (!active) onShow(tab.id) }}>
          <Globe size={12} aria-hidden /><span>{name}</span>
        </button>
        {canClose && <button type="button" className="watched-browser-tab-close" aria-label={`Close ${name}`} title="Close tab" disabled={busy}
          onClick={() => onClose(tab.id)}><X size={12} aria-hidden /></button>}
      </span>
    })}
    {canNew && (tabs.length
      ? <button type="button" className="watched-browser-tab-new" aria-label={`New tab on ${host}`} title="New tab" disabled={busy} onClick={onNew}><Plus size={14} aria-hidden /></button>
      : <button type="button" className="watched-browser-tab-open" disabled={busy} onClick={onNew}>Open tab</button>)}
  </div>
}
