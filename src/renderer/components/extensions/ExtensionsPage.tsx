import { useEffect, useId, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import type { ExtensionCatalogListing, ExtensionSummary } from '../../../shared/extensions/types'
import { extensionErrorText, extensionsProfile, useExtensionsStore } from '../../stores/extensionsStore'
import { RowMenu } from '../integrations/RowMenu'
import { SettingsSearch } from '../settings/SettingsSearch'
import { Segmented } from '../settings/SettingsRow'
import { DelayedLoader } from '../ui/DelayedLoader'
import { ExtensionInstallModal, type ExtensionInstallTarget } from './ExtensionInstallModal'
import { ExtensionPage, InstallButton, type ExtensionPageTab } from './ExtensionPage'
import { ExtensionRegistriesModal } from './ExtensionRegistriesModal'
import { ExtensionScreenshotStrip } from './ExtensionScreenshots'
import { ExtensionUninstallModal } from './ExtensionSettings'
import { ExtensionBotFaces, ExtensionLogo, ExtensionRowControls, extensionStatusLine, ExtensionSwitch, matchesQuery, missingSettingsOf, TrustBadge, updateOf, type ExtensionActions } from './extensionUi'
import '../../styles/settings.css'
import '../../styles/extensions.css'

type Tab = 'installed' | 'marketplace'

const TABS = [
  { value: 'installed' as const, label: 'Installed' },
  { value: 'marketplace' as const, label: 'Marketplace' }
]

/**
 * The Extensions rail page, the one place for everything about an extension: what is installed, the marketplace, and one
 * extension's page (`ExtensionPage`). A click on one opens its Overview, the gear its Settings.
 * The catalogs shown are the cached ones; opening the page also has the service check those not checked for a while.
 */
export function ExtensionsPage() {
  const installed = useExtensionsStore((s) => s.installed)
  const loaded = useExtensionsStore((s) => s.loaded)
  const listings = useExtensionsStore((s) => s.catalogListings)
  const catalogLoading = useExtensionsStore((s) => s.catalogLoading)
  const staleRegistryIds = useExtensionsStore((s) => s.staleRegistryIds)
  const storeError = useExtensionsStore((s) => s.error)
  const selectedId = useExtensionsStore((s) => s.selectedExtensionId)
  const selectExtension = useExtensionsStore((s) => s.selectExtension)
  const loadCatalog = useExtensionsStore((s) => s.loadCatalog)
  const syncCatalog = useExtensionsStore((s) => s.syncCatalog)
  const syncing = useExtensionsStore((s) => s.syncing)
  const syncErrors = useExtensionsStore((s) => s.syncErrors)
  const registries = useExtensionsStore((s) => s.registries)
  const setEnabled = useExtensionsStore((s) => s.setEnabled)
  const update = useExtensionsStore((s) => s.update)
  const rollback = useExtensionsStore((s) => s.rollback)
  const inspectLocal = useExtensionsStore((s) => s.inspectLocal)
  const loadAccounts = useExtensionsStore((s) => s.loadAccounts)

  const [chosenTab, setChosenTab] = useState<Tab | null>(null)
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState<string | null>(null)
  const [installTarget, setInstallTarget] = useState<ExtensionInstallTarget | null>(null)
  /** Updates that ask for more than was approved, asked about one after another. */
  const [toApprove, setToApprove] = useState<ExtensionSummary[]>([])
  const [uninstallingId, setUninstallingId] = useState<string | null>(null)
  const [selectedListingKey, setSelectedListingKey] = useState<string | null>(null)
  const [pageTab, setPageTab] = useState<ExtensionPageTab>('overview')
  const [registriesOpen, setRegistriesOpen] = useState(false)
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set())
  /** `pending` as it is now, for Update all, which outlives the render that began it. */
  const running = useRef(new Set<string>())
  const [updatingAll, setUpdatingAll] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Until the person picks a tab: Installed when something is installed, else the marketplace.
  const tab: Tab = chosenTab ?? (loaded && installed.length === 0 ? 'marketplace' : 'installed')

  // Leaving the page forgets the open extension: the rail item always comes back to the list.
  useEffect(() => () => selectExtension(null), [selectExtension])
  // Whether the accounts still work, so a row can say one stopped. The service reuses an answer for a minute.
  const accountKeys = installed.flatMap(({ record, accounts }) => {
    const key = accounts.length > 0 && record.status !== 'disabled' && record.manifest.contributes?.settings?.find((setting) => setting.kind === 'accounts')?.key
    return key ? [`${record.extensionId} ${key}`] : []
  }).join('\n')
  useEffect(() => {
    for (const row of accountKeys.split('\n').filter(Boolean)) {
      const [extensionId, key] = row.split(' ')
      void loadAccounts(extensionId!, key!, { check: true }).catch(() => undefined)
    }
  }, [accountKeys, loadAccounts])
  useEffect(() => {
    void loadCatalog()
    void syncCatalog({ due: true })
  }, [loadCatalog, syncCatalog])
  const syncErrorText = syncErrors.length === 0 ? null
    : syncErrors.length === 1
      ? `${registries.find((registry) => registry.id === syncErrors[0].registryId)?.name ?? 'A source'} could not be refreshed: ${syncErrors[0].message}`
      : `${syncErrors.length} sources could not be refreshed.`

  const selected = selectedId ? installed.find((summary) => summary.record.extensionId === selectedId) : undefined
  const selectedListing = selectedListingKey ? listings.find((listing) => `${listing.registryId}:${listing.entry.id}` === selectedListingKey) : undefined
  const installedById = useMemo(() => new Map(installed.map((summary) => [summary.record.extensionId, summary])), [installed])
  const uninstalling = uninstallingId ? installedById.get(uninstallingId) : undefined
  const categories = useMemo(() => [...new Set(listings.flatMap((listing) => listing.entry.categories ?? []))].sort(), [listings])
  const shownInstalled = installed
    .filter((summary) => matchesQuery(query, summary.record.manifest.name, summary.record.manifest.description, summary.record.manifest.publisher))
    .sort((a, b) => a.record.manifest.name.localeCompare(b.record.manifest.name))
  const shownListings = listings
    .filter((listing) => !category || listing.entry.categories?.includes(category))
    .filter((listing) => matchesQuery(query, listing.entry.name, listing.entry.summary, listing.publisher.displayName))

  /** Runs one change of an extension; its controls wait meanwhile. Returns what went wrong. */
  const run = async (extensionId: string, task: () => Promise<unknown>): Promise<string | null> => {
    setPending(new Set(running.current.add(extensionId)))
    try {
      await task()
      return null
    } catch (cause) {
      return extensionErrorText(cause)
    } finally {
      running.current.delete(extensionId)
      setPending(new Set(running.current))
    }
  }
  const change = async (summary: ExtensionSummary, task: () => Promise<unknown>) => {
    setError(null)
    setError(await run(summary.record.extensionId, task))
  }
  const openAt = (extensionId: string, at: ExtensionPageTab) => {
    setError(null)
    setPageTab(at)
    setSelectedListingKey(null)
    selectExtension(extensionId)
  }
  const target = ({ record }: ExtensionSummary) => ({ extensionId: record.extensionId, expectedGeneration: record.generation })
  const askFor = (summary: ExtensionSummary) => setToApprove((was) => [...was.filter((row) => row.record.extensionId !== summary.record.extensionId), summary])
  /** Updates it, unless it was updated meanwhile or is being changed. One that asks for more waits for an answer, now or from an earlier try: that is asked. */
  const updateOne = async (extensionId: string): Promise<string | null> => {
    const current = () => useExtensionsStore.getState().installed.find((row) => row.record.extensionId === extensionId)
    const summary = current()
    if (!summary || !updateOf(summary) || running.current.has(extensionId)) return null
    const failure = summary.record.pendingUpdate ? null : await run(extensionId, () => update(target(summary)))
    const waiting = current()
    if (!failure && waiting?.record.pendingUpdate) askFor(waiting)
    return failure
  }
  const updateAll = async (summaries: readonly ExtensionSummary[]) => {
    setError(null)
    setUpdatingAll(true)
    const failures: string[] = []
    const profile = extensionsProfile()
    for (const { record } of summaries) {
      const failure = await updateOne(record.extensionId)
      // The rest were this profile's.
      if (extensionsProfile() !== profile) return
      if (failure) failures.push(`${record.manifest.name}: ${failure}`)
    }
    setUpdatingAll(false)
    if (failures.length > 0) setError(failures.join('\n'))
  }
  const actions: ExtensionActions = {
    pending,
    open: (extensionId) => openAt(extensionId, 'overview'),
    openSettings: (extensionId) => openAt(extensionId, 'settings'),
    toggle: (summary, enabled) => void change(summary, () => setEnabled({ ...target(summary), enabled })),
    update: (summary) => {
      setError(null)
      void updateOne(summary.record.extensionId).then(setError)
    },
    rollback: (summary) => void change(summary, () => rollback(target(summary))),
    uninstall: (summary) => setUninstallingId(summary.record.extensionId)
  }
  /** One that needs an account or a key opens at that step. */
  const installDone = (extensionId: string) => {
    const summary = useExtensionsStore.getState().installed.find((row) => row.record.extensionId === extensionId)
    if (summary && missingSettingsOf(summary).length > 0) openAt(extensionId, 'settings')
  }
  const install = (listing: ExtensionCatalogListing) => setInstallTarget({ kind: 'registry', listing })
  const approving = installTarget ? undefined : toApprove[0]
  const dialogs = <>
    {installTarget && <ExtensionInstallModal target={installTarget} onClose={() => setInstallTarget(null)} onDone={installDone} />}
    {approving && <ExtensionInstallModal key={approving.record.extensionId} target={{ kind: 'update', summary: approving }} onDone={installDone}
      onClose={() => setToApprove((was) => was.filter((row) => row !== approving))} />}
    {uninstalling && <ExtensionUninstallModal summary={uninstalling} onClose={() => setUninstallingId(null)} />}
  </>

  const installLocal = async () => {
    setError(null)
    try {
      const path = await window.mousse.extensions.pickLocalPackage({})
      if (!path) return
      setInstallTarget({ kind: 'local', path, inspected: await inspectLocal(path) })
    } catch (cause) {
      setError(extensionErrorText(cause))
    }
  }

  const shownSummary = selected ?? (selectedListing && installedById.get(selectedListing.entry.id))
  if (shownSummary || selectedListing) {
    return <ExtensionsPane dialogs={dialogs}>
      <ExtensionPage key={shownSummary?.record.extensionId ?? selectedListing!.entry.id} summary={shownSummary} listing={selectedListing} tab={pageTab} onTab={setPageTab}
        actions={actions} stale={selectedListing !== undefined && staleRegistryIds.includes(selectedListing.registryId)} error={error} onInstall={install}
        onBack={() => { setError(null); setSelectedListingKey(null); selectExtension(null) }} />
    </ExtensionsPane>
  }

  const shownError = error ?? storeError
  return <ExtensionsPane dialogs={<>
    {dialogs}
    {registriesOpen && <ExtensionRegistriesModal onClose={() => setRegistriesOpen(false)} />}
  </>}>
    <div className="extensions-list">
      <header className="extensions-head">
        <h1>Extensions</h1>
        <Segmented value={tab} options={TABS} onChange={setChosenTab} ariaLabel="Show" />
        <RowMenu label="More extension actions" iconSize={17} items={[
          { label: 'Check for updates', action: 'check-updates', disabled: syncing, onSelect: () => void syncCatalog() },
          { label: 'Install local package…', action: 'install-local', onSelect: () => void installLocal() },
          { label: 'Manage sources…', action: 'manage-sources', onSelect: () => setRegistriesOpen(true) }
        ]} />
      </header>
      <SettingsSearch value={query} onChange={setQuery} ariaLabel={tab === 'installed' ? 'Search installed extensions' : 'Search the marketplace'} className="extensions-search" />
      {shownError && <p className="settings-status-bad extensions-error" role="alert">{shownError}</p>}
      {syncErrorText && <p className="settings-status-bad extensions-error" role="alert" title={syncErrors.map((row) => row.message).join('\n')}>
        {syncErrorText} <button type="button" className="settings-btn" data-action="retry-sync" disabled={syncing} onClick={() => void syncCatalog()}>Retry</button>
      </p>}

      {tab === 'installed' ? <InstalledList
        loaded={loaded}
        summaries={shownInstalled}
        filtered={query.trim() !== ''}
        actions={actions}
        onUpdateAll={updatingAll ? undefined : (summaries) => void updateAll(summaries)}
        onBrowse={() => setChosenTab('marketplace')}
      /> : <>
        {categories.length > 0 && <div className="extensions-categories" role="group" aria-label="Category">
          {[null, ...categories].map((name) => <button key={name ?? 'all'} type="button" className={`extensions-category${category === name ? ' on' : ''}`}
            aria-pressed={category === name} onClick={() => setCategory(name)}>{name ?? 'All'}</button>)}
        </div>}
        {staleRegistryIds.length > 0 && !syncing && <p className="settings-status-warn extensions-error">The marketplace is out of date: installing waits until it refreshes.</p>}
        {(catalogLoading || syncing) && listings.length === 0 ? <div className="extensions-loader"><DelayedLoader label="Loading extensions" /></div>
          : shownListings.length === 0 ? <p className="settings-muted extensions-empty">{query || category ? 'Nothing matches.' : 'Nothing listed yet.'}</p>
            : <div className="extension-rows">{shownListings.map((listing) => <ListingRow key={`${listing.registryId}:${listing.entry.id}`} listing={listing}
              installed={installedById.get(listing.entry.id)} actions={actions} stale={staleRegistryIds.includes(listing.registryId)} onInstall={install}
              onOpen={() => { setError(null); setPageTab('overview'); setSelectedListingKey(`${listing.registryId}:${listing.entry.id}`) }} />)}</div>}
      </>}
    </div>
  </ExtensionsPane>
}

/** The page's pane, which scrolls, and the dialogs over it. */
function ExtensionsPane({ children, dialogs }: { children: ReactNode; dialogs: ReactNode }) {
  return <section className="extensions-page settings-scope settings-pane" aria-label="Extensions">
    <div className="extensions-page-body">{children}</div>
    {dialogs}
  </section>
}

/** One extension in a list. A click anywhere on it that is not one of its controls opens it. */
function ExtensionRow({ logo, name, line, tone, lineTitle, onOpen, children, ...rest }: {
  logo: string | undefined
  name: string
  line: ReactNode
  tone?: 'warn' | 'bad'
  lineTitle: string
  onOpen: () => void
  /** Its controls. */
  children: ReactNode
  'data-extension-id'?: string
}) {
  return <div className="extension-row" onClick={(event: MouseEvent) => { if (!(event.target as HTMLElement).closest('button, a, input')) onOpen() }} {...rest}>
    <ExtensionLogo src={logo} name={name} />
    <div className="extension-row-text">
      <button type="button" className="extension-row-open" title={name} onClick={onOpen}>{name}</button>
      <span className={`extension-line${tone ? ` settings-status-${tone}` : ''}`} data-extension-status="" title={lineTitle}>{line}</span>
    </div>
    <div className="extension-row-controls">{children}</div>
  </div>
}

function InstalledList({ loaded, summaries, filtered, actions, onUpdateAll, onBrowse }: {
  loaded: boolean
  summaries: ExtensionSummary[]
  filtered: boolean
  actions: ExtensionActions
  /** Absent while it runs. */
  onUpdateAll?: (summaries: ExtensionSummary[]) => void
  onBrowse: () => void
}) {
  if (!loaded) return <div className="extensions-loader"><DelayedLoader label="Loading extensions" /></div>
  if (summaries.length === 0) {
    return filtered
      ? <p className="settings-muted extensions-empty">Nothing matches.</p>
      : <p className="settings-muted extensions-empty">No extensions yet. <button type="button" className="settings-btn" onClick={onBrowse}>Browse the marketplace</button></p>
  }
  const updates = summaries.filter((summary) => updateOf(summary))
  const rest = summaries.filter((summary) => !updateOf(summary))
  return <>
    {updates.length > 0 && <RowGroup title="Updates" count={updates.length} action={updates.length > 1 && <button type="button" className="extension-quiet-btn is-soft" data-action="update-all"
      disabled={!onUpdateAll} onClick={() => onUpdateAll?.(updates)}>Update all</button>}>
      {updates.map((summary) => <InstalledRow key={summary.record.extensionId} summary={summary} actions={actions} />)}
    </RowGroup>}
    {rest.length > 0 && <RowGroup title="Installed" count={rest.length}>
      {rest.map((summary) => <InstalledRow key={summary.record.extensionId} summary={summary} actions={actions} />)}
    </RowGroup>}
  </>
}

function RowGroup({ title, count, action, children }: { title: string; count: number; action?: ReactNode; children: ReactNode }) {
  const id = useId()
  return <section className="extension-row-group" aria-labelledby={id}>
    <header><h2 id={id}>{title}<span>{count}</span></h2>{action}</header>
    <div className="extension-rows">{children}</div>
  </section>
}

function InstalledRow({ summary, actions }: { summary: ExtensionSummary; actions: ExtensionActions }) {
  const { record } = summary
  const { extensionId, manifest: { name } } = record
  const update = updateOf(summary)
  const status = extensionStatusLine(summary)
  // What is wrong comes before what an update brings.
  const line = update && !status.tone ? update.notes ?? `Version ${update.version}` : status.text
  return <ExtensionRow data-extension-id={extensionId} logo={summary.iconDataUrl} name={name} line={line} tone={status.tone} lineTitle={line} onOpen={() => actions.open(extensionId)}>
    <ExtensionBotFaces botIds={summary.connectedBotIds} />
    {summary.missingSettings.length > 0 && record.status !== 'disabled' && record.status !== 'revoked' && <button type="button" className="extension-quiet-btn" data-action="set-up" aria-label={`Set up ${name}`} onClick={() => actions.openSettings(extensionId)}>Set up</button>}
    <ExtensionRowControls summary={summary} actions={actions} />
    <ExtensionSwitch summary={summary} actions={actions} />
  </ExtensionRow>
}

function ListingRow({ listing, installed, actions, stale, onOpen, onInstall }: {
  listing: ExtensionCatalogListing
  /** The installed copy: its row opens its page and has its Update, gear and ⋯. */
  installed?: ExtensionSummary
  actions: ExtensionActions
  stale: boolean
  onOpen: () => void
  onInstall: (listing: ExtensionCatalogListing) => void
}) {
  const { entry, publisher } = listing
  return <div className="extension-listing" data-listing-id={entry.id}>
    <ExtensionRow logo={listing.iconDataUrl} name={entry.name} lineTitle={entry.summary} onOpen={installed ? () => actions.open(entry.id) : onOpen}
      line={<><span className="extension-publisher">{publisher.displayName} <TrustBadge tier={publisher.trustTier} /></span> · {entry.summary}</>}>
      {installed ? <ExtensionRowControls summary={installed} actions={actions} /> : <InstallButton listing={listing} stale={stale} onInstall={onInstall} />}
    </ExtensionRow>
    <ExtensionScreenshotStrip extensionId={entry.id} registryId={listing.registryId} name={entry.name} expectedCount={entry.screenshots?.length ?? 0} />
  </div>
}
