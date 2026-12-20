import { createContext, memo, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, RefreshCw } from '../lib/icons'
import { attentionReason, otherUsageFigure, usageInstanceId } from '../lib/usageSections'
import { usageLevel } from '../lib/subscriptionUsage'
import type { ProviderUsage } from '../../shared/providerAuth'
import { Collapse, COLLAPSE_OPEN_MS, COLLAPSE_STAGGER_ITEMS, COLLAPSE_STAGGER_MS } from './ui/Collapse'
import { UsageBar } from './UsageBar'
import { UsageRowMenu, type UsageRowActions } from './UsageRowMenu'
import { UsageProviderName } from '../lib/usageProviderName'

/** Whether the list a row joins is open and done opening: only then does a joining row grow in itself. */
const ListSettledContext = createContext(false)

/**
 * Where one provider's row sits in a list, kept across its skeleton and its real row so swapping one
 * for the other changes nothing around it. Both of its motions play once, when they happen, and never
 * again: a provider that joins a list that is already open grows in from no height (rows there when
 * the list opens are carried by the list's own motion), and a row that replaces its skeleton fades in.
 */
export function UsageRowSlot({ children, hidden, loading }: { children: ReactNode; hidden?: boolean; loading?: boolean }) {
  const joined = useRef(useContext(ListSettledContext)).current
  const wasLoading = useRef(!!loading)
  const [filled, setFilled] = useState(false)
  // Before paint, so the row never shows at full strength for a frame before its fade starts.
  useLayoutEffect(() => {
    if (wasLoading.current && !loading) setFilled(true)
    wasLoading.current = !!loading
  }, [loading])
  return <div className={`usage-row-slot${joined ? ' is-new' : ''}${hidden ? ' is-hidden' : ''}`} data-hidden={hidden || undefined}>
    <div className={`usage-row-slot-clip${filled ? ' is-filled' : ''}`}>{children}</div>
  </div>
}

/** A provider's row while its usage is still on the way: its name and a slim placeholder. */
export function UsageRowSkeleton({ provider }: { provider: ProviderUsage }) {
  return <div className="usage-slim-row" data-testid="usage-row-loading" aria-busy="true">
    <span className="usage-slim-name"><UsageProviderName provider={provider} /></span>
    <span className="usage-skeleton usage-skeleton-figure" aria-hidden="true" />
  </div>
}

/** A subscription card's body while its usage is on the way: two slim single-line rows, matching the loaded layout. */
export function UsageCardSkeleton() {
  return <div className="usage-windows usage-card-skeleton" data-testid="usage-card-loading" aria-busy="true" aria-label="Loading usage">
    {[0, 1].map((index) => <div key={index} className="usage-window" aria-hidden="true">
      <span className="usage-skeleton usage-skeleton-label" />
      <span className="usage-skeleton usage-skeleton-bar" />
      <span className="usage-skeleton usage-skeleton-value" />
    </div>)}
  </div>
}

export function UsageRefreshButton({ provider, refreshing, onRefresh }: {
  provider: ProviderUsage
  refreshing: boolean
  onRefresh: (providerId: string) => void
}) {
  return <button type="button" className="settings-icon-btn" data-testid="usage-provider-refresh"
    onClick={() => onRefresh(provider.id)} disabled={refreshing} aria-busy={refreshing || undefined}
    aria-label={`Refresh ${provider.label} usage`} title="Refresh">
    <RefreshCw size={14} aria-hidden="true" className={refreshing ? 'icon-spin' : undefined} />
  </button>
}

/** One provider in Other usage: its name, and its key figure on the right; a mini bar only against a limit. */
export function OtherUsageRow({ provider, computerName, menu }: { provider: ProviderUsage; computerName?: string; menu?: ReactNode }) {
  const figure = otherUsageFigure(provider)
  return <div className="usage-slim-row" data-testid="usage-other-row">
    <span className="usage-slim-name"><UsageProviderName provider={provider} />{computerName && <span className="settings-muted"> · {computerName}</span>}</span>
    <span className="usage-slim-figure">
      {figure.remaining !== undefined && <span className="usage-slim-bar"><UsageBar remaining={figure.remaining} label={provider.label} size="cell" /></span>}
      <span className={figure.muted ? 'settings-muted' : figure.remaining !== undefined ? 'usage-level-text' : undefined} data-usage-level={figure.remaining !== undefined ? usageLevel(figure.remaining) : undefined} title={figure.muted ? provider.message : undefined}>{figure.text}</span>
      {menu}
    </span>
  </div>
}

/** One provider in Needs attention: its name, why in a few words, and Reconnect where signing in again fixes it. */
export function AttentionRow({ provider, computerName, onReconnect, menu }: { provider: ProviderUsage; computerName?: string; onReconnect?: (instanceId: string) => void; menu?: ReactNode }) {
  const reason = attentionReason(provider)
  return <div className="usage-slim-row usage-attention-row" data-testid="usage-attention-row" tabIndex={-1}>
    <span className="usage-slim-name"><UsageProviderName provider={provider} />{computerName && <span className="settings-muted"> · {computerName}</span>}</span>
    <span className="usage-slim-figure">
      <span className="settings-muted" title={provider.message}>{reason.text}</span>
      {reason.reconnect && onReconnect && !computerName && <button type="button" className="usage-text-btn" data-testid="usage-reconnect" onClick={() => onReconnect(usageInstanceId(provider))}>Reconnect</button>}
      {menu}
    </span>
  </div>
}

/**
 * One provider's place in Other usage or Needs attention: its skeleton or its row, and its "…" menu
 * (`actions`, not for another computer's rows). Memoized on plain props, so one provider's answer
 * during a refresh re-renders that row only.
 */
export const UsageListRow = memo(function UsageListRow({ kind, provider, computerName, loading, hidden, actions, onReconnect, onRefresh, refreshing = false }: {
  kind: 'other' | 'attention'
  provider: ProviderUsage
  computerName?: string
  loading: boolean
  hidden: boolean
  actions?: UsageRowActions
  onReconnect?: (instanceId: string) => void
  onRefresh?: (providerId: string) => void
  refreshing?: boolean
}) {
  const menu = <>
    {onRefresh && <UsageRefreshButton provider={provider} refreshing={refreshing} onRefresh={onRefresh} />}
    {actions && !computerName && <UsageRowMenu provider={provider} hidden={hidden} actions={actions} />}
  </>
  const place = computerName ? { computerName } : {}
  return <UsageRowSlot hidden={hidden} loading={loading}>
    {loading
      ? <UsageRowSkeleton provider={provider} />
      : kind === 'other'
        ? <OtherUsageRow provider={provider} {...place} menu={menu} />
        : <AttentionRow provider={provider} {...place} {...(onReconnect ? { onReconnect } : {})} menu={menu} />}
  </UsageRowSlot>
})

/**
 * A compact list under its own header, "Other usage · 1 ⌄": a background, no border; it opens and
 * closes with the app's collapse motion. Needs attention is \`dimmed\`.
 */
export function UsageCollapsibleSection({ id, title, count, open, onToggle, dimmed, className, children }: {
  id: string
  title: string
  count?: number
  open: boolean
  onToggle: () => void
  dimmed?: boolean
  className?: string
  children: ReactNode
}) {
  const bodyId = useId()
  // The list counts as settled once it has been open past its opening motion; opening or closing it
  // starts over, so rows that mount with the list never grow by themselves.
  const [settled, setSettled] = useState(false)
  const [seenOpen, setSeenOpen] = useState(open)
  if (open !== seenOpen) {
    setSeenOpen(open)
    setSettled(false)
  }
  useEffect(() => {
    if (!open) return
    const timer = setTimeout(() => setSettled(true), COLLAPSE_OPEN_MS + COLLAPSE_STAGGER_MS * (COLLAPSE_STAGGER_ITEMS - 1) + 60)
    return () => clearTimeout(timer)
  }, [open])
  return <section id={id} className={`usage-section usage-enter${dimmed ? ' is-dimmed' : ''}${className ? ` ${className}` : ''}`} data-testid={`usage-section-${id}`} data-open={open}>
    <button type="button" className="usage-section-head" aria-expanded={open} aria-controls={bodyId} onClick={onToggle}>
      <span>{title}</span>
      {count !== undefined && <span className="settings-muted">· {count}</span>}
      <ChevronDown size={14} aria-hidden="true" className="usage-section-chevron" />
    </button>
    <Collapse open={open} id={bodyId} className="usage-section-body" {...(count !== undefined ? { itemCount: count } : {})}>
      <ListSettledContext.Provider value={settled}>{children}</ListSettledContext.Provider>
    </Collapse>
  </section>
}
