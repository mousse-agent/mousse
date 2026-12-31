import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { UsageHistorySection } from './UsageHistorySection'
import { ALL_PROVIDERS, UsageFilters, usageHistoryAgent, usageProviderFamily, usageProviderLabel, useUsageFilters } from './UsageFilters'
import { USAGE_AGENT_LABELS, type UsageAgentId } from '../../shared/usageHistory'
import { UsageTabs, readUsageTab, rememberUsageTab, type UsageTab } from './UsageTabs'
import { UsageLimitTrends } from './UsageLimitTrends'
import { paceRemaining } from '../lib/usagePace'
import { accountTrendProviders, type LimitTrend, type LimitTrendRange } from '../../shared/limitTrends'
import { LimitTrendsReplyError, parseLimitTrends } from '../lib/limitTrends'
import { machineStatusLabel } from '../lib/storageUsage'
import { parseRemoteUsageLimits, REMOTE_READING_BACKOFF_MS, remoteUsageFailure, remoteUsageReading } from '../lib/remoteUsageLimits'
import { AlertTriangle, ExternalLink, RefreshCw } from '../lib/icons'
import { useComputers } from '../lib/computers'
import {
  ALL_COMPUTERS, THIS_COMPUTER, planCreditsLabel, resetsLabel, totalResets, formatResetShort, formatWindowUnknown, orderUsageWindows, remainingNow, rememberedUsageComputer, rememberUsageComputer, resetPassed, resetTooltip, shortUsageNote, staleReasonLabel,
  usageLevel, usageReadAtLabel, usageReadingTime, usageRows, usageRunningLow, usageSelection, type AccountUsage, type ComputerUsage, resetEffect, resetOutcomeText
} from '../lib/subscriptionUsage'
import { useAppStore } from '../stores/appStore'
import { localDeviceName } from './sideCard/deviceMenu'
import { SettingsGroup } from './settings/SettingsRow'
import { DelayedLoader } from './ui/DelayedLoader'
import { Select } from './ui/Select'
import { CLAUDE_USAGE_ID } from './bots/botUsageRing'
import { needsProxyKey, ProxyKeyNote, UsageSettingsButton, type SaveProxyKey } from './UsageProxyControls'
import type { ProvidersUsageResponse, ProviderUsage, ProviderUsageWindow, UsageSlot, UseLimitResetResponse } from '../../shared/providerAuth'
import { UsageBar } from './UsageBar'
import { providerLogo, usageProviderTitle } from '../lib/usageProviderName'
import { activeAccountsLabel, UsageAccountsView } from './UsageAccountsView'
import { UsageResetsChip } from './UsageResetsChip'
import { soonestCredit, UsageResetButton, UsageResetConfirm, type ResetFlow } from './UsageResetAction'
import { ipcErrorLine } from '../lib/errorText'
import { UsageRowMenu, type UsageRowActions } from './UsageRowMenu'
import { ApiUsageRows, useVirtualLimit, VirtualLimitButton } from './ApiUsageRows'
import { ApiUsageTrends } from './ApiUsageTrends'
import { creditUsage } from '../lib/apiUsage'
import { showToast } from './ui/Toast'
import { runWithToast } from '../lib/actionToast'
import { readHiddenUsage, writeHiddenUsage } from '../lib/usageHidden'
import { onProviderSignInChanged } from '../lib/providerSnapshots'
import { usageInstanceId } from '../lib/usageSections'
import { UsageCardSkeleton, UsageCollapsibleSection, UsageListRow, UsageRefreshButton } from './UsageSections'
import { motionAllowed } from './ui/Collapse'
import { isPlan, needsAttention, orderAttention, rememberedSectionOpen, rememberSectionOpen, usageMissing, usageOmitted } from '../lib/usageSections'
import { applyAccount, applyFailure, applyPreview, applyProvider, entriesResponse, keepCached, loadingIds as entriesLoading, recentlyRead, refreshEntries, removeEntry, startEntries, type UsageEntry } from '../lib/progressiveUsage'
import { openProvider, openSettingsSection } from '../lib/settingsNavigation'
import { isSpeechProvider } from '../../shared/speechProviders'
import '../styles/settings.css'
import '../styles/usage.css'

/** How often an open Usage page reads the limits again. */
export const USAGE_REFRESH_MS = 5 * 60_000

/**
 * One limit window as a tight single-line row: label, slim bar filled to what is left, and percentage
 * left with its countdown. An unknown share leaves the bar empty; a passed reset reads "Unknown · reset passed".
 */
function UsageBarRow({ entry, now }: { entry: ProviderUsageWindow; now: number }) {
  const remaining = remainingNow(entry, now)
  const expired = remaining === undefined && resetPassed(entry.resetsAt, now)
  const reset = expired ? undefined : formatResetShort(entry.resetsAt, now)
  const pace = remaining === undefined ? undefined : paceRemaining(entry, now)
  const tooltip = expired ? 'Reset passed — awaiting fresh reading' : resetTooltip(entry.resetsAt, now)
  return <div className="usage-window" data-testid="usage-window" data-remaining={remaining ?? 'unknown'}>
    <span className="usage-window-label" title={entry.label}>{entry.label}</span>
    <div className="usage-window-bar" title={pace === undefined ? undefined : paceTitle(remaining, pace)}>
      <UsageBar remaining={remaining} label={entry.label} size="summary" {...(pace === undefined ? {} : { pace })} />
    </div>
    <span className="usage-window-meta" title={tooltip}>
      {remaining === undefined
        ? <span className="settings-muted">{formatWindowUnknown(entry.resetsAt, now)}</span>
        : <>
            <span className="usage-window-used usage-level-text" data-usage-level={usageLevel(remaining)}>{remaining}% <span className="settings-muted">left</span></span>
            {reset && <span className="usage-window-reset settings-muted">· {reset}</span>}
          </>}
    </span>
  </div>
}

/** The provider's own note, in a few words, with the detail on hover. When the windows were taken is in the header. */
function UsageNote({ provider }: { provider: ProviderUsage }) {
  const note = shortUsageNote(provider.message)
  if (!note) return provider.windows.length === 0 && !provider.credit && !provider.apiUsage ? <p className="usage-message settings-muted">No usage reported.</p> : null
  return <p className={`usage-message${provider.status === 'error' ? ' settings-status-bad' : ' settings-muted'}`} data-testid="usage-note" title={note.detail}>{note.text}</p>
}

/** The tick in words, for the bar's tooltip: ahead of pace is using it faster than evenly. */
function paceTitle(remaining: number | undefined, pace: number): string {
  const even = `Even pace: ${Math.round(pace)}% left by now`
  if (remaining === undefined) return even
  const gap = Math.round(pace - remaining)
  return `${even} · ${gap === 0 ? 'on pace' : gap > 0 ? `${gap} points ahead of pace` : `${-gap} points behind pace`}`
}

/** "As of 14:05" in the header, only for windows reported earlier than this reading. */
function UsageReadAt({ provider, now }: { provider: ProviderUsage; now: number }) {
  const label = usageReadAtLabel(provider.readAt, now)
  if (!label) return null
  return <span className="usage-provider-read-at settings-muted" data-testid="usage-read-at" title={`Reported ${new Date(provider.readAt!).toLocaleString()}`}>{label}</span>
}

interface UsageProviderCardProps {
  collapseAccounts?: boolean
  provider: ProviderUsage
  /** Another computer's reading: its name. */
  computerName?: string
  /** Its fresh usage is still on the way. */
  waiting: boolean
  /** This computer's reading: proxy controls act on it. */
  local: boolean
  now: number
  /** It can use one of its limit resets here. */
  canReset: boolean
  /** The reset flow, when it is this card's. */
  flow: ResetFlow | null
  /** Reads this provider again, alone. */
  onRefresh: (providerId: string) => void
  /** Shows its own Refresh button (this computer's reading). */
  refreshable: boolean
  /** Its own read is running. */
  refreshing: boolean
  /** Its "…" menu (an API key's card), and whether it is hidden from the page and only shown on request. */
  actions?: UsageRowActions
  hidden?: boolean
  onManage: (url: string) => void
  onSaveProxyKey?: SaveProxyKey
  onClearProxyKey?: (providerId: string) => Promise<void>
  onStartReset: (providerId: string) => void
  onConfirmReset: (provider: ProviderUsage) => void
  onCancelReset: () => void
}

/**
 * One provider's card: a plan's limit windows or its accounts' table, or an API key's amounts. Memoized on
 * its props, so one provider's answer during a refresh re-renders that card only.
 */
const UsageProviderCard = memo(function UsageProviderCard({ collapseAccounts = false, provider, computerName, waiting, local, now, canReset, flow, onRefresh, refreshable, refreshing, actions, hidden = false, onManage, onSaveProxyKey, onClearProxyKey, onStartReset, onConfirmReset, onCancelReset }: UsageProviderCardProps) {
  // Several sign-ins (a proxy): a summary strip and a table instead of one bar per window.
  const multi = provider.accounts && provider.accounts.length > 1 ? provider.accounts : undefined
  const refreshThis = () => onRefresh(provider.id)
  // Another computer's card names the account its limits belong to, so the same provider on two computers is told apart.
  const account = !local ? provider.signedInAs?.email ?? (provider as AccountUsage).accountLabel : undefined
  const stale = staleReasonLabel(provider.staleReason)
  const amounts = provider.apiUsage ?? (provider.credit && creditUsage(provider.credit))
  const [virtualLimit, saveVirtualLimit] = useVirtualLimit(provider.apiUsage?.limitId ?? provider.id)
  const canLimit = local && !!provider.apiUsage?.limitId && !!(provider.apiUsage?.counter ?? provider.apiUsage?.mousse)
  return <SettingsGroup
    // A proxy is named in the gear's tooltip, not in the title.
    title={provider.source && !provider.proxy ? `${usageProviderTitle(provider)} · ${provider.source}` : usageProviderTitle(provider)}
    icon={providerLogo(provider.id)}
    description={stale ? <span className="usage-stale-reason" data-testid="usage-stale-reason">{stale}</span> : undefined}
    titleAction={account || provider.plan || multi || planCreditsLabel(provider.planCredits) || resetsLabel(provider.resets) || (provider.proxy && onSaveProxyKey && onClearProxyKey && local) || canLimit
      ? <>
          {account && <span className="usage-provider-plan settings-muted" data-testid="usage-provider-account">{account}</span>}
          {provider.plan && <span className="usage-provider-plan settings-muted" data-testid="usage-provider-plan">{provider.plan}</span>}
          {!multi && planCreditsLabel(provider.planCredits) && <span className="usage-provider-plan settings-muted" data-testid="usage-provider-credits">{planCreditsLabel(provider.planCredits)}</span>}
          {multi && provider.proxy && <span className="usage-provider-plan settings-muted" data-testid="usage-provider-source">via CLI API proxy</span>}
          {!multi && <UsageResetsChip resets={provider.resets} now={now} />}
          {!multi && canReset && <UsageResetButton
            resets={provider.resets}
            hint={provider.windows.some((window) => usageRunningLow(remainingNow(window, now) ?? 100))}
            onStart={() => onStartReset(provider.id)}
          />}
          {provider.proxy && onSaveProxyKey && onClearProxyKey && local && <UsageSettingsButton provider={provider} onSave={onSaveProxyKey} onClear={onClearProxyKey} onSaved={refreshThis} />}
          {canLimit && <VirtualLimitButton key={provider.apiUsage!.limitId} label={provider.label} unit={provider.apiUsage!.unit} limit={virtualLimit} onSave={saveVirtualLimit} />}
        </>
      : undefined}
    className={`usage-provider usage-enter${hidden ? ' is-hidden' : ''}`}
    action={computerName || provider.manageUrl || provider.readAt || multi || refreshable || actions
      ? <span className="usage-provider-actions">
          {/* First, so the buttons that always show line up from card to card. */}
          {actions && <UsageRowMenu provider={provider} hidden={hidden} actions={actions} />}
          <UsageReadAt provider={provider} now={now} />
          {multi && totalResets(multi) > 0 && <span className="usage-provider-active settings-muted" data-testid="usage-resets-total">{totalResets(multi)} reset{totalResets(multi) === 1 ? '' : 's'} across accounts</span>}
          {multi && <span className="usage-provider-active settings-muted" data-testid="usage-accounts-active">{activeAccountsLabel(multi)}</span>}
          {computerName && <span className="usage-provider-computer settings-muted" data-testid="usage-provider-computer">{computerName}</span>}
          {refreshable && <UsageRefreshButton provider={provider} refreshing={refreshing} onRefresh={onRefresh} />}
          {provider.manageUrl && <button type="button" className="settings-icon-btn" onClick={() => onManage(provider.manageUrl!)} aria-label={`Open ${provider.label} usage page`} title="Open the provider's usage page">
            <ExternalLink size={14} aria-hidden="true" />
          </button>}
        </span>
      : undefined}
  >
    {waiting && !multi && <UsageCardSkeleton />}
    {multi
      ? <UsageAccountsView accounts={multi} now={now} collapseAccounts={collapseAccounts} />
      : provider.windows.length > 0 && <div className="usage-windows">
          {orderUsageWindows(provider.windows).map((entry) => <UsageBarRow key={entry.id} entry={entry} now={now} />)}
        </div>}
    {amounts && <ApiUsageRows usage={amounts} limit={canLimit ? virtualLimit : undefined} now={now} />}
    {needsProxyKey(provider) && onSaveProxyKey && local
      ? <ProxyKeyNote provider={provider} onSave={onSaveProxyKey} onSaved={refreshThis} />
      : !multi && !waiting && <UsageNote provider={provider} />}
    {!multi && canReset && <UsageResetConfirm
      resets={provider.resets}
      flow={flow}
      onConfirm={() => onConfirmReset(provider)}
      onCancel={onCancelReset}
    />}
  </SettingsGroup>
})

/**
 * Claude's usage is shown only as its CLI API proxy reads it: without the proxy's numbers it has no row or card,
 * except the card that asks for the proxy's key, which is how those numbers start.
 */
export function hiddenClaude(provider: ProviderUsage): boolean {
  if (provider.id !== CLAUDE_USAGE_ID || needsProxyKey(provider)) return false
  return !provider.proxy || (provider.windows.length === 0 && !provider.accounts?.length)
}

/** Another computer's limits on their way (`loading`), or why they could not be read (`failed`). */
export interface RemoteUsageStatus {
  loading?: boolean
  failed?: string
}

export interface SubscriptionUsageViewProps {
  /** The last reading, kept after a failed refresh. Null before the first one arrives. */
  usage: ProvidersUsageResponse | null
  loading: boolean
  /** The last read failed. */
  failed: boolean
  now: number
  /** The computer picker, only when the person has other computers: this one's name and the others. */
  computers?: { selfName: string; others: ReadonlyArray<{ id: string; name: string }> }
  /** The picked computer (default All computers) and how to change it. */
  selected?: string
  onSelect?: (value: string) => void
  /** Other computers' readings, by node id, when they share them. */
  remote?: readonly ComputerUsage[]
  /** Other computers whose limits are still on their way, or could not be read (why and what to do, in one line). */
  remoteStatus?: Readonly<Record<string, RemoteUsageStatus>>
  /** Reads every provider again (Refresh all, Retry). */
  onRefresh: () => void
  /** Reads one of this computer's providers again from its Refresh button or after a reset. */
  onRefreshProvider?: (providerId: string) => void
  /** Providers whose own read is running. */
  refreshingIds?: ReadonlySet<string>
  onManage: (url: string) => void
  /** Saves or removes the key of the CLI API proxy a provider's usage is read through. */
  onSaveProxyKey?: SaveProxyKey
  onClearProxyKey?: (providerId: string) => Promise<void>
  /** Providers whose usage has not arrived yet: drawn as skeletons in the section their slot suggests. */
  loadingIds?: ReadonlySet<string>
  /** Opens a provider's settings (an instance id), for Reconnect. */
  onReconnect?: (instanceId: string) => void
  /** Uses one of a provider's limit resets (Codex); the chip asks first. */
  onUseReset?: (providerId: string, creditId: string | undefined) => Promise<UseLimitResetResponse>
  /** Providers hidden from this page (API keys and Needs attention rows), and what their "…" menu does. */
  hidden?: ReadonlySet<string>
  rowActions?: UsageRowActions
  /** Usage history over time. With it the page has two tabs: History shows it, Limits the limits. */
  history?: ReactNode
  toolbar?: ReactNode
  providerFamily?: string
  /** The 5-hour and weekly limits over time, at the top of the Limits tab; or an API key's use, with its own title. */
  limitTrends?: ReactNode
  trendsTitle?: string
  tab?: UsageTab
  onTab?: (tab: UsageTab) => void
}

export function SubscriptionUsageView({ usage, loading, failed, now, computers, selected, onSelect, remote, remoteStatus, onRefresh, onRefreshProvider, refreshingIds, onManage, onSaveProxyKey, onClearProxyKey, loadingIds, onReconnect, hidden, rowActions, onUseReset, history, limitTrends, trendsTitle = 'Limit trends', toolbar, providerFamily, tab = 'history', onTab }: SubscriptionUsageViewProps) {
  // One provider read again when the page can, else all of them.
  const refreshOne = useCallback((providerId: string) => (onRefreshProvider ? onRefreshProvider(providerId) : onRefresh()), [onRefreshProvider, onRefresh])
  const [showHidden, setShowHidden] = useState(false)
  // Using a limit reset, for one card at a time: asked from its header button, answered in its own row.
  const [resetFlow, setResetFlow] = useState<ResetFlow | null>(null)
  // One reset at a time: a second Reset now while one is out uses nothing (each call spends a credit).
  const resetRunning = useRef(false)
  const runReset = async (provider: ProviderUsage) => {
    if (!onUseReset || resetRunning.current) return
    resetRunning.current = true
    const credit = soonestCredit(provider.resets)
    setResetFlow({ providerId: provider.id, phase: 'working' })
    try {
      const { outcome } = await onUseReset(provider.id, credit?.id)
      const failed = resetOutcomeText(outcome)
      if (failed) {
        setResetFlow({ providerId: provider.id, phase: 'failed', message: failed })
        refreshOne(provider.id)
        return
      }
      setResetFlow({ providerId: provider.id, phase: 'done', message: resetEffect(credit?.type ?? 'codexRateLimits').done })
      refreshOne(provider.id)
      setTimeout(() => setResetFlow((current) => (current?.providerId === provider.id && current.phase === 'done' ? null : current)), 2500)
    } catch (error) {
      // Why, when the provider or its proxy said (no proxy key, ChatGPT refused it), in its few words.
      setResetFlow({ providerId: provider.id, phase: 'failed', message: ipcErrorLine(error) || "Couldn't use the reset" })
      // The reset may still have been used (a timeout): read the limits again before anyone tries again.
      refreshOne(provider.id)
    } finally {
      resetRunning.current = false
    }
  }
  // The cards' reset callbacks keep their identity, so a card re-renders only when its own props change.
  const runResetRef = useRef(runReset)
  runResetRef.current = runReset
  const confirmReset = useCallback((provider: ProviderUsage) => void runResetRef.current(provider), [])
  const startReset = useCallback((providerId: string) => setResetFlow({ providerId, phase: 'confirm' }), [])
  const cancelReset = useCallback(() => setResetFlow(null), [])
  const [trendsOpen, setTrendsOpen] = useState<boolean | undefined>(() => rememberedSectionOpen('trends'))
  const [attentionOpen, setAttentionOpen] = useState<boolean>(() => rememberedSectionOpen('attention') ?? false)
  const readAt = usage ? usageReadingTime(usage.fetchedAt) : undefined
  const picked = computers ? usageSelection(selected ?? ALL_COMPUTERS, [THIS_COMPUTER, ...computers.others.map((other) => other.id)]) : THIS_COMPUTER
  // Each computer's hide rule applies to its own readings before accounts are matched across computers, so a reading
  // hidden here never takes a shown one from another computer down with it.
  // A provider still on its way keeps its placeholder: whether Claude has the proxy's numbers is known only once read.
  const shownHere = (usage?.providers ?? []).filter((provider) => !usageOmitted(provider) && (!hiddenClaude(provider) || !!loadingIds?.has(provider.id)))
  // Another computer's Claude has no proxy here: it is hidden only when that computer sent no numbers for it.
  const shownThere = (computers ? remote ?? [] : []).map((reading) => ({
    ...reading,
    providers: reading.providers.filter((provider) =>
      !usageOmitted(provider) &&
      !(provider.id === CLAUDE_USAGE_ID && provider.windows.length === 0 && !provider.accounts?.length && !provider.signedOut && provider.status !== 'error'))
  }))
  const fromOthers = new Set<ProviderUsage>(shownThere.flatMap((reading) => reading.providers))
  const readings: ComputerUsage[] = usage ? [{ id: THIS_COMPUTER, name: computers?.selfName ?? '', providers: shownHere }, ...shownThere] : []
  const rows = usageRows(readings, picked).filter(({ provider }) => !providerFamily || usageProviderFamily(provider.id) === providerFamily)
  const pickedOther = picked !== ALL_COMPUTERS && picked !== THIS_COMPUTER
  const pickedName = computers?.others.find((other) => other.id === picked)?.name ?? 'That computer'
  const pickedStatus = pickedOther ? remoteStatus?.[picked] : undefined
  const pickedWaiting = pickedOther && !!pickedStatus?.loading && !remote?.some((reading) => reading.id === picked)
  // Why another computer's limits are missing: the picked one's alone, or every one that failed in All computers.
  const remoteNotes = picked === ALL_COMPUTERS
    ? (computers?.others ?? []).flatMap((other) => (remoteStatus?.[other.id]?.failed ? [{ id: other.id, text: remoteStatus[other.id]!.failed! }] : []))
    : []
  // This computer's own reading (or one merged with it that won as fresher): its controls act here.
  const localRow = (row: { provider: ProviderUsage; computerName?: string }) =>
    !pickedOther && !fromOthers.has(row.provider) && !!usage?.providers.includes(row.provider)
  // Every provider has its card: plans first, then API keys, then those without numbers. Signed out and failing
  // ones are rows in Needs attention.
  const placed = rows.map((row) => {
    const loading = !!loadingIds?.has(row.provider.id)
    return { ...row, loading, failing: needsAttention(row.provider, loading), plan: isPlan(row.provider) }
  })
  const plans = placed.filter((row) => row.plan && !row.failing)
  // What is hidden from the page waits behind the footer's Show; shown, it stays dimmed.
  const isHidden = (row: { provider: ProviderUsage; computerName?: string }) => !row.computerName && !!hidden?.has(row.provider.id)
  const hideable = placed.filter((row) => !row.plan || row.failing)
  const hiddenCount = hideable.filter(isHidden).length
  const shown = hideable.filter((row) => showHidden || !isHidden(row))
  const others = shown.filter((row) => !row.failing)
  const cards = [...plans, ...others.filter((row) => !usageMissing(row.provider)), ...others.filter((row) => usageMissing(row.provider))]
  const attention = orderAttention(shown.filter((row) => row.failing))
  const listRow = (row: (typeof placed)[number]) => <UsageListRow
    key={row.key}
    provider={row.provider}
    {...(row.computerName ? { computerName: row.computerName } : {})}
    loading={row.loading}
    hidden={isHidden(row)}
    {...(rowActions && !pickedOther ? { actions: rowActions } : {})}
    {...(onReconnect && !pickedOther ? { onReconnect } : {})}
    {...(onRefreshProvider && localRow(row) ? { onRefresh: refreshOne, refreshing: !!refreshingIds?.has(row.provider.id) } : {})}
  />
  // Collapse Limit trends by default once 3+ plan cards are shown, so accounts sit above the fold.
  const trendsShown = trendsOpen ?? (usage !== null && plans.length < 3)
  const toggleTrends = () => { const next = !trendsShown; setTrendsOpen(next); rememberSectionOpen('trends', next) }
  const toggleAttention = () => { const next = !attentionOpen; setAttentionOpen(next); rememberSectionOpen('attention', next) }
  // With history, the limits are one of the page's tabs; without it they are the whole page.
  const showLimits = !history || tab === 'limits'
  const bodyRef = useRef<HTMLDivElement>(null)
  const changeTab = (next: UsageTab) => {
    if (next !== tab && bodyRef.current) bodyRef.current.scrollTop = 0
    onTab?.(next)
  }
  const refreshAll = showLimits && !pickedOther && (usage || !loading) && <button type="button" className="settings-btn" data-testid="usage-refresh" onClick={onRefresh} disabled={loading} aria-busy={loading || undefined}>
    <RefreshCw size={14} aria-hidden="true" className={loading ? 'icon-spin' : undefined} />
    Refresh all
  </button>
  const revealAttention = () => {
    setAttentionOpen(true)
    rememberSectionOpen('attention', true)
    changeTab('limits')
    // On another tab the section is drawn first, then scrolled to.
    requestAnimationFrame(() => document.getElementById('usage-attention')?.scrollIntoView({ block: 'nearest', behavior: motionAllowed() ? 'smooth' : 'auto' }))
  }
  return <section className="subscription-usage-page settings-scope" aria-label="Usage">
    <header className={`rail-page-header usage-heading${history ? ' has-tabs' : ''}`}>
      <div className="usage-heading-start">
        {!toolbar && computers && showLimits && <Select
          className="usage-computer-select"
          variant="menu"
          size="small"
          ariaLabel="Computer"
          data-testid="usage-computer"
          value={picked}
          onChange={(value) => onSelect?.(value)}
          options={[
            { value: ALL_COMPUTERS, label: 'All computers' },
            { value: THIS_COMPUTER, label: `${computers.selfName} · this computer` },
            ...computers.others.map((other) => ({ value: other.id, label: other.name }))
          ]}
        />}
      </div>
      {history && <UsageTabs tab={tab} onTab={changeTab} />}
      <div className="usage-heading-end">
        {attention.length > 0 && <button type="button" className="usage-attention-chip" data-testid="usage-attention-chip" onClick={revealAttention} title="Needs attention" aria-label={`${attention.length} need attention`}>
          <AlertTriangle size={12} aria-hidden="true" />{attention.length}
        </button>}
        {!toolbar && refreshAll}
      </div>
    </header>
    <div className="subscription-usage-page-body" ref={bodyRef}>
      <div className={`usage-content${history ? ' has-history' : ''}`}>
        {toolbar}
        {/* Kept while Limits shows, so coming back draws the last reading at once. */}
        {history && <div id="usage-history-panel" role="tabpanel" aria-labelledby="usage-history-tab" hidden={tab === 'limits'}>{history}</div>}
        {showLimits && <div id="usage-limits-panel" {...(history ? { role: 'tabpanel', 'aria-labelledby': 'usage-limits-tab', className: 'usage-limits' } : {})}>
          {history && limitTrends && <UsageCollapsibleSection
            id="usage-trends"
            title={trendsTitle}
            className="usage-trends-section"
            open={trendsShown}
            onToggle={toggleTrends}
          >
            {limitTrends}
          </UsageCollapsibleSection>}
          {toolbar && refreshAll && <div className="usage-limits-actions">{refreshAll}</div>}
          {failed && <p className="usage-error" role="alert" data-testid="usage-error">
            <span>
              <span className="settings-status-bad">Couldn&apos;t refresh usage.</span>
              {usage && <span className="settings-muted" data-testid="usage-stale"> {readAt ? `Showing usage from ${readAt}.` : 'Showing earlier usage.'}</span>}
            </span>
            <button type="button" className="settings-btn" data-testid="usage-retry" onClick={onRefresh} disabled={loading}>Retry</button>
          </p>}
          {!usage && loading && <DelayedLoader label="Loading usage" className="usage-loader" data-testid="usage-loading" />}
          {pickedWaiting && <DelayedLoader label={`Loading ${pickedName}’s limits`} className="usage-loader" data-testid="usage-remote-loading" />}
          {usage && rows.length === 0 && !loading && !pickedWaiting && <p className="settings-muted usage-empty" data-testid="usage-empty">{
            pickedStatus?.failed ? pickedStatus.failed
              : providerFamily ? 'No limits reported for this provider.'
                : pickedOther ? `${pickedName} has no providers with limits.` : 'No subscription providers are connected.'
          }</p>}
          {cards.map((row) => {
            const { key, provider, computerName, loading: waiting } = row
            // Proxy controls act on this computer's Claude only.
            const local = localRow(row)
            return <UsageProviderCard
              key={key}
              collapseAccounts={!!toolbar}
              provider={provider}
              {...(computerName ? { computerName } : {})}
              waiting={waiting}
              local={local}
              now={now}
              canReset={!!onUseReset && local && !!provider.resettable}
              flow={resetFlow?.providerId === provider.id ? resetFlow : null}
              onRefresh={refreshOne}
              refreshable={!!onRefreshProvider && local}
              refreshing={!!refreshingIds?.has(provider.id)}
              {...(!row.plan && rowActions && !pickedOther && !computerName ? { actions: rowActions, hidden: isHidden(row) } : {})}
              onManage={onManage}
              {...(onSaveProxyKey ? { onSaveProxyKey } : {})}
              {...(onClearProxyKey ? { onClearProxyKey } : {})}
              onStartReset={startReset}
              onConfirmReset={confirmReset}
              onCancelReset={cancelReset}
            />
          })}
          {attention.length > 0 && <UsageCollapsibleSection id="usage-attention" title="Needs attention" count={attention.length} open={attentionOpen} onToggle={toggleAttention} dimmed>
            {attention.map(listRow)}
          </UsageCollapsibleSection>}
          {remoteNotes.map((note) => <p key={note.id} className="settings-muted usage-remote-note" data-testid="usage-remote-note">{note.text}</p>)}
          {hiddenCount > 0 && <p className="usage-hidden-footer settings-muted" data-testid="usage-hidden-footer">
            {hiddenCount} hidden · <button type="button" className="usage-text-btn" data-testid="usage-hidden-toggle" onClick={() => setShowHidden((value) => !value)}>{showHidden ? 'Hide' : 'Show'}</button>
          </p>}
        </div>}
      </div>
    </div>
  </section>
}

/** Why another computer's limit trends could not be read: its Mousse has no routed read yet, or the History tab's words. */
const OUTDATED = 'outdated'
function trendFailure(error: unknown): string {
  if ((error as { code?: unknown } | null)?.code === 'computer_outdated') return OUTDATED
  return error instanceof LimitTrendsReplyError ? 'Sent an unreadable reply' : machineStatusLabel(error)
}
// What the page asks of the app, defined once so the cards and rows they reach keep their props.
const manageUsage = (url: string) => void window.mousse.providers.openLoginUrl(url)
const saveProxyKey: SaveProxyKey = (providerId, key) => window.mousse.providers.setUsageProxyKey(providerId, key)
const clearProxyKey = (providerId: string) => window.mousse.providers.clearUsageProxyKey(providerId)
const useReset = (providerId: string, creditId: string | undefined) => window.mousse.providers.useLimitReset({ providerId, ...(creditId ? { creditId } : {}) })

export function SubscriptionUsagePage({ onClose }: { onClose: () => void }) {
  // One computer: no picker. With others, a picker defaults to All computers and is kept for the session.
  const byNode = useComputers().byNode
  const others = Object.values(byNode).filter((computer) => computer.online).map((computer) => ({ id: computer.node, name: computer.name }))
  const linked = Object.keys(byNode).length > 0
  const selfName = useAppStore((state) => localDeviceName(state.appInfo?.deviceName))
  const [picked, setPicked] = useState(rememberedUsageComputer)
  const [tab, setTab] = useState<UsageTab>(readUsageTab)
  const changeTab = useCallback((next: UsageTab) => { setTab(next); rememberUsageTab(next) }, [])
  const pickComputer = useCallback((value: string) => { setPicked(value); rememberUsageComputer(value) }, [])
  const effective = usageSelection(picked, [THIS_COMPUTER, ...others.map((other) => other.id)])
  useEffect(() => {
    // The picked computer went away: back to All computers, also for the rest of the session.
    if (linked && effective !== picked) { setPicked(effective); rememberUsageComputer(effective) }
  }, [effective, linked, picked])
  const [entries, setEntries] = useState<UsageEntry[] | null>(null)
  const [loading, setLoading] = useState(false)
  // The providers whose own read is running, for their cards' spinning Refresh.
  const [reading, setReading] = useState<ReadonlySet<string>>(() => new Set())
  const [failed, setFailed] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const mounted = useRef(true)
  // The limits' trends, this computer's own readings: read when Limits shows, after each read of the usage.
  const { filters, update: updateFilters } = useUsageFilters()
  const trendRange = filters.range === '90d' ? '30d' : filters.range
  const historyAgent = usageHistoryAgent(filters.provider)
  const [historyAgents, setHistoryAgents] = useState<readonly UsageAgentId[]>([])
  const rememberHistoryAgents = useCallback((agents: readonly UsageAgentId[]) => {
    setHistoryAgents((current) => agents.every((agent) => current.includes(agent)) ? current : [...new Set([...current, ...agents])])
  }, [])
  // This computer's trends, or with another computer picked, that computer's own (its routed `providers.limitTrends`).
  // All computers shows this computer's alone.
  const trendNode = effective === THIS_COMPUTER || effective === ALL_COMPUTERS ? undefined : effective
  const trendSource = trendNode ?? THIS_COMPUTER
  const [trendRead, setTrendRead] = useState<{ source: string; range: LimitTrendRange; trends: LimitTrend[]; accounts?: string[]; failed?: string } | null>(null)
  // A read of this computer's usage keeps new limit readings: its trends are read again once none is running.
  const busy = !trendNode && (loading || reading.size > 0)
  // Another computer's trends are read again on the page's own refresh cadence while Limits shows them.
  const [trendTick, setTrendTick] = useState(0)
  useEffect(() => {
    if (tab !== 'limits' || !trendNode) return
    const timer = setInterval(() => setTrendTick((tick) => tick + 1), USAGE_REFRESH_MS)
    return () => clearInterval(timer)
  }, [tab, trendNode])
  useEffect(() => {
    if (tab !== 'limits' || busy) return
    let current = true
    const read = trendNode
      ? window.mousse.providers.limitTrends(trendRange, trendNode).then(parseLimitTrends)
      : Promise.resolve(window.mousse.providers.limitTrends?.(trendRange)).then((reply) => ({ trends: Array.isArray(reply?.trends) ? reply.trends : [] }))
    void read
      .then((reply) => { if (current) setTrendRead({ source: trendSource, range: trendRange, ...reply }) })
      .catch((error: unknown) => { if (current) setTrendRead({ source: trendSource, range: trendRange, trends: [], failed: trendFailure(error) }) })
    return () => { current = false }
  }, [tab, trendRange, trendNode, trendSource, busy, trendTick])
  // Other computers' current limits, each read from that computer itself (`usage.limits`), while Limits shows them:
  // the picked one, or every one online in All computers. A failed read says why instead of showing an older reading.
  const remoteTargets = tab !== 'limits' ? [] : effective === ALL_COMPUTERS ? others : others.filter((other) => other.id === effective)
  const remoteKey = remoteTargets.map((other) => `${other.id}\u0000${other.name}`).join('\u0001')
  const [remoteReads, setRemoteReads] = useState<Readonly<Record<string, ComputerUsage>>>({})
  const [remoteStatus, setRemoteStatus] = useState<Readonly<Record<string, RemoteUsageStatus>>>({})
  useEffect(() => {
    if (!remoteKey) return
    let current = true
    const targets = remoteKey.split('\u0001').map((row) => { const [id, name] = row.split('\u0000'); return { id: id!, name: name! } })
    const timers = new Map<string, ReturnType<typeof setTimeout>>()
    const retries = new Map<string, number>()
    const seq = new Map<string, number>()
    const clearTimer = (id: string) => {
      const timer = timers.get(id)
      if (timer !== undefined) {
        clearTimeout(timer)
        timers.delete(id)
      }
    }
    const fetchTarget = (target: { id: string; name: string }, isRetry: boolean) => {
      clearTimer(target.id)
      const run = (seq.get(target.id) ?? 0) + 1
      seq.set(target.id, run)
      if (!isRetry) setRemoteStatus((shown) => ({ ...shown, [target.id]: { ...shown[target.id], loading: true } }))
      void Promise.resolve()
        .then(() => window.mousse.platformRequest.request('bridge.hub.usageLimits', { target: target.id }))
        .then((reply) => {
          const reading = parseRemoteUsageLimits(reply, target)
          if (!current || seq.get(target.id) !== run) return
          setRemoteReads((shown) => ({ ...shown, [target.id]: reading }))
          setRemoteStatus((shown) => ({ ...shown, [target.id]: {} }))
          if (remoteUsageReading(reading)) {
            const attempt = retries.get(target.id) ?? 0
            if (attempt < REMOTE_READING_BACKOFF_MS.length) {
              retries.set(target.id, attempt + 1)
              const timer = setTimeout(() => {
                timers.delete(target.id)
                fetchTarget(target, true)
              }, REMOTE_READING_BACKOFF_MS[attempt]!)
              timers.set(target.id, timer)
            }
          } else {
            retries.delete(target.id)
          }
        })
        .catch((error: unknown) => {
          if (!current || seq.get(target.id) !== run) return
          retries.delete(target.id)
          setRemoteStatus((shown) => ({ ...shown, [target.id]: { failed: remoteUsageFailure(error, target.name) } }))
        })
    }
    const runCycle = () => {
      for (const id of timers.keys()) clearTimer(id)
      retries.clear()
      for (const target of targets) fetchTarget(target, false)
    }
    runCycle()
    const interval = setInterval(runCycle, USAGE_REFRESH_MS)
    return () => {
      current = false
      clearInterval(interval)
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    }
  }, [remoteKey])
  const shownTargets = new Set<string>(remoteTargets.map((other) => other.id))
  // A computer whose last read failed shows nothing from before: its line says why.
  const remote = Object.values(remoteReads).filter((reading) => shownTargets.has(reading.id) && !remoteStatus[reading.id]?.failed)
  // Each provider's read belongs to the latest run that asked for it: a newer read of the same provider
  // (Refresh all, or its own Refresh) makes an older one's answer stale; other providers' reads carry on.
  const generation = useRef(0)
  const listRun = useRef(0)
  const runs = useRef(new Map<string, number>())
  const entriesRef = useRef(entries)
  entriesRef.current = entries
  const markReading = useCallback((ids: readonly string[], on: boolean) => setReading((current) => {
    const next = new Set(current)
    for (const id of ids) { if (on) next.add(id); else next.delete(id) }
    return next
  }), [])
  /** One provider's progressive read, as run \`run\`; its answers land only while that run is its latest. */
  const readSlot = useCallback(async (slot: UsageSlot, run: number) => {
    const latest = () => mounted.current && runs.current.get(slot.id) === run
    const update = (change: (shown: UsageEntry[]) => UsageEntry[]) => {
      if (latest()) setEntries((shown) => (shown ? change(shown) : shown))
    }
    const providers = window.mousse.providers
    try {
      if (slot.previewAccounts) {
        // Several proxy sign-ins: listed first, then filled in one by one.
        const { provider: preview } = await providers.getUsageFor({ providerId: slot.id, preview: true })
        if (preview?.accounts?.length) {
          update((shown) => applyPreview(shown, preview))
          await Promise.all(preview.accounts.filter((account) => account.pending).map(async (account) => {
            const { account: read } = await providers.getUsageFor({ providerId: slot.id, accountId: account.id }).catch(() => ({ account: undefined }))
            update((shown) => applyAccount(shown, slot.id, read ?? { id: account.id, label: account.label, windows: [], problem: 'Not reachable' }))
          }))
          return
        }
      }
      const { provider } = await providers.getUsageFor({ providerId: slot.id })
      update((shown) => (provider ? applyProvider(shown, provider) : removeEntry(shown, slot.id)))
    } catch {
      update((shown) => applyFailure(shown, slot.id))
    } finally {
      if (runs.current.get(slot.id) === run) {
        runs.current.delete(slot.id)
        if (mounted.current) markReading([slot.id], false)
      }
    }
  }, [markReading])
  /**
   * Every provider: the list at once, each with its last reading, then each one as its own read answers.
   * Automatic refresh keeps readings from the last ten minutes, including background reads.
   */
  const loadUsage = useCallback(async ({ skipRecent = false }: { skipRecent?: boolean } = {}) => {
    setLoading(true)
    const run = ++generation.current
    listRun.current = run
    try {
      const { slots } = await window.mousse.providers.usageSlots()
      if (!mounted.current || listRun.current !== run) return
      const at = Date.now()
      const recent = skipRecent ? slots.filter((slot) => !runs.current.has(slot.id) && recentlyRead(slot, at)) : []
      const kept = new Set(recent.map((slot) => slot.id))
      const toRead = slots.filter((slot) => !kept.has(slot.id) && (!skipRecent || !runs.current.has(slot.id)))
      for (const slot of toRead) runs.current.set(slot.id, run)
      setEntries((shown) => keepCached(shown ? refreshEntries(shown, slots) : startEntries(slots), recent))
      markReading(toRead.map((slot) => slot.id), true)
      setFailed(false)
      await Promise.all(toRead.map((slot) => readSlot(slot, run)))
    } catch {
      // The list itself failed: the page keeps what it shows and says so.
      if (mounted.current && listRun.current === run) setFailed(true)
    } finally {
      if (mounted.current && listRun.current === run) { setLoading(false); setNow(Date.now()) }
    }
  }, [markReading, readSlot])
  /** One provider read again, alone. */
  const refreshProvider = useCallback(async (providerId: string) => {
    const slot = entriesRef.current?.find((entry) => entry.slot.id === providerId)?.slot
    if (!slot) return
    const run = ++generation.current
    runs.current.set(providerId, run)
    markReading([providerId], true)
    await readSlot(slot, run)
    if (mounted.current) setNow(Date.now())
  }, [markReading, readSlot])
  // Kept between renders, with each provider's own object, so the cards and rows that did not change skip re-rendering.
  const usage: ProvidersUsageResponse | null = useMemo(() => (entries ? entriesResponse(entries, now) : null), [entries, now])
  const loadingIds = useMemo(() => (entries ? entriesLoading(entries) : undefined), [entries])
  const profileId = useAppStore((state) => state.profileId)
  const [hidden, setHidden] = useState<Set<string>>(() => readHiddenUsage(profileId))
  useEffect(() => setHidden(readHiddenUsage(profileId)), [profileId])
  const changeHidden = useCallback((change: (next: Set<string>) => void) => {
    setHidden((current) => {
      const next = new Set(current)
      change(next)
      writeHiddenUsage(profileId, next)
      return next
    })
  }, [profileId])
  // The same switch as Settings → Providers: off on this computer at once, with Undo; existing threads stay as they are.
  const disable = useCallback(async (provider: ProviderUsage) => {
    const instanceId = usageInstanceId(provider)
    const setEnabled = (enabled: boolean) => runWithToast(enabled ? 'enable' : 'disable', async () => {
      await window.mousse.providers.instances.setEnabled(instanceId, enabled)
      void loadUsage()
    })
    if (!await setEnabled(false)) return
    showToast({ message: `Disabled ${provider.label}`, key: `usage-disabled:${instanceId}`, action: { label: 'Undo', run: () => void setEnabled(true) } })
  }, [loadUsage])
  const rowActions = useMemo<UsageRowActions>(() => ({
    onHide: (provider) => {
      changeHidden((next) => next.add(provider.id))
      showToast({ message: 'Hidden', key: 'usage-hidden', action: { label: 'Undo', run: () => changeHidden((next) => next.delete(provider.id)) } })
    },
    onUnhide: (provider) => changeHidden((next) => next.delete(provider.id)),
    onDisable: (provider) => void disable(provider)
  }), [changeHidden, disable])
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const refresh = useCallback(() => void loadUsage(), [loadUsage])
  const refreshOne = useCallback((providerId: string) => void refreshProvider(providerId), [refreshProvider])
  const reconnect = useCallback((instanceId: string) => {
    closeRef.current()
    // A speech key is saved in the speech model picker, not in Providers.
    if (isSpeechProvider(instanceId.replace(/^pi:/, ''))) openSettingsSection('speech', 'speech-read-aloud')
    else openProvider(instanceId)
  }, [])
  useEffect(() => {
    mounted.current = true
    const refreshStale = () => void loadUsage({ skipRecent: true })
    refreshStale()
    const timer = setInterval(refreshStale, USAGE_REFRESH_MS)
    // A provider signed in, out or to another account: read again. The event names no provider, so the
    // whole progressive read runs; every row keeps what it shows until its own fresh reading replaces it.
    const stopListening = onProviderSignInChanged(() => void loadUsage())
    return () => { mounted.current = false; clearInterval(timer); stopListening() }
  }, [loadUsage])
  const computers = others.length ? { selfName, others } : undefined
  const providerFamily = filters.provider === ALL_PROVIDERS ? undefined : filters.provider
  const providers = new Map<string, string>()
  const addProvider = (id: string, label: string) => {
    const family = usageProviderFamily(id)
    providers.set(family, usageProviderLabel(family, label))
  }
  for (const agent of historyAgents) addProvider(agent, USAGE_AGENT_LABELS[agent])
  for (const trend of trendRead?.trends ?? []) addProvider(trend.id, trend.label.split(' · ')[0]!)
  for (const provider of usage?.providers ?? []) {
    if (!usageOmitted(provider) && !hiddenClaude(provider)) addProvider(provider.id, provider.label)
  }
  if (providerFamily && !providers.has(providerFamily)) addProvider(providerFamily, providerFamily)
  const trendsShown = trendRead?.source === trendSource && trendRead.range === trendRange
  const currentTrends = trendsShown ? trendRead.trends : []
  const scopedTrends = currentTrends.filter((trend) => !providerFamily || usageProviderFamily(trend.id) === providerFamily)
  // Which providers chart their accounts one by one: by this computer's sign-ins, or by the other computer's own,
  // which it names in its reply (this computer has none of them).
  const accountProviders = trendNode
    ? (trendsShown ? trendRead.accounts ?? [] : []).filter((id) => scopedTrends.some((trend) => trend.id.startsWith(`${id}#`)))
    : accountTrendProviders(scopedTrends, usage?.providers ?? [])
  // Once a provider reports its accounts individually, its older provider-level reading would double-count them.
  const groupedTrends = scopedTrends.filter((trend) => !accountProviders.includes(trend.id))
  const accountTrends = accountProviders.length > 0 && groupedTrends.every((trend) => usageProviderFamily(trend.id) === usageProviderFamily(accountProviders[0]!))
  // An API key has no 5-hour or weekly limit to chart: picked in the filter, or without any plan's limits, its use per
  // day takes the chart instead. Dollars and credits share no scale, so without a pick credits show only on their own.
  const apiKeys = trendNode ? [] : (usage?.providers ?? []).flatMap((provider) => provider.apiUsage && !hidden.has(provider.id)
    ? [{ family: usageProviderFamily(provider.id), label: provider.label, usage: provider.apiUsage }] : [])
  const dollars = apiKeys.filter((key) => key.usage.unit === 'USD')
  const chartedKeys = providerFamily ? apiKeys.filter((key) => key.family === providerFamily)
    : trendsShown && currentTrends.length === 0 ? (dollars.length ? dollars : apiKeys) : []
  const unsupportedProvider = providerFamily && !historyAgent ? providers.get(providerFamily) : undefined
  const trendComputer = others.find((other) => other.id === trendNode)?.name ?? 'that computer'
  const trendFailed = trendsShown ? trendRead.failed : undefined
  const emptyTrends = trendFailed === OUTDATED ? `Update Mousse on ${trendComputer} to see its limit trends here.`
    : trendFailed && trendNode ? `Couldn’t read limit trends. ${trendComputer}: ${trendFailed.toLowerCase()}.`
      : trendFailed ? 'Couldn’t read limit trends' : 'No limit readings yet'
  return <SubscriptionUsageView
    usage={usage}
    loading={loading}
    failed={failed}
    now={now}
    computers={computers}
    selected={effective}
    onSelect={pickComputer}
    remote={remote}
    remoteStatus={remoteStatus}
    onRefresh={refresh}
    onRefreshProvider={refreshOne}
    refreshingIds={reading}
    onManage={manageUsage}
    onSaveProxyKey={saveProxyKey}
    onClearProxyKey={clearProxyKey}
    loadingIds={loadingIds}
    onReconnect={reconnect}
    hidden={hidden}
    rowActions={rowActions}
    onUseReset={useReset}
    toolbar={<UsageFilters
      providers={providers}
      filters={filters}
      {...(computers ? { computers } : {})}
      computer={effective}
      tab={tab}
      onChange={updateFilters}
      onComputer={pickComputer}
    />}
    {...(providerFamily ? { providerFamily } : {})}
    history={<UsageHistorySection
      {...(computers ? { devices: computers, device: effective } : {})}
      {...(unsupportedProvider ? { unsupportedProvider } : {})}
      range={filters.range}
      agent={historyAgent}
      hidden={filters.hidden}
      onProviders={rememberHistoryAgents}
      onToggle={(agent) => updateFilters({ hidden: filters.hidden.includes(agent) ? filters.hidden.filter((id) => id !== agent) : [...filters.hidden, agent] })}
    />}
    trendsTitle={chartedKeys.length ? 'Usage trends' : 'Limit trends'}
    limitTrends={chartedKeys.length ? <ApiUsageTrends
      keys={chartedKeys}
      days={trendRange === '24h' ? undefined : trendRange === '7d' ? 7 : 30}
      now={now}
      {...(computers && effective === ALL_COMPUTERS ? { source: selfName } : {})}
    /> : <UsageLimitTrends
      trends={groupedTrends}
      range={trendRange}
      empty={emptyTrends}
      loading={!trendsShown}
      accounts={!!accountTrends}
      {...(computers && effective === ALL_COMPUTERS ? { source: selfName } : {})}
    />}
    tab={tab}
    onTab={changeTab}
  />
}
