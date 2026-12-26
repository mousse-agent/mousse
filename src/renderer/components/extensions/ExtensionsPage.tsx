import { useEffect, useMemo, useState, type MouseEvent } from 'react'
import type { ExtensionCatalogListing, ExtensionSummary } from '../../../shared/extensions/types'
import { ArrowLeft, RefreshCw } from '../../lib/icons'
import { extensionErrorText, useExtensionsStore } from '../../stores/extensionsStore'
import { RowMenu } from '../integrations/RowMenu'
import { SettingsSearch } from '../settings/SettingsSearch'
import { Segmented, SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { DelayedLoader } from '../ui/DelayedLoader'
import { ExtensionDetailView, ExtensionUninstallModal } from './ExtensionDetailView'
import { ExtensionInstallModal, type ExtensionInstallTarget } from './ExtensionInstallModal'
import { ExtensionRegistriesModal } from './ExtensionRegistriesModal'
import { ExtensionScreenshotGallery, ExtensionScreenshotStrip } from './ExtensionScreenshots'
import { ExtensionBotFaces, ExtensionDetails, ExtensionLogo, ExtensionRowControls, extensionStatusLine, ExtensionSwitch, MadeBy, matchesQuery, missingSettingsOf, TrustBadge, type ExtensionActions } from './extensionUi'
import '../../styles/settings.css'
import '../../styles/extensions.css'

type Tab = 'installed' | 'marketplace'

const TABS = [
  { value: 'installed' as const, label: 'Installed' },
  { value: 'marketplace' as const, label: 'Marketplace' }
]

/**
 * The Extensions rail page, the one place for everything about an extension: what is installed, the marketplace, and one
 * extension's page. The gear or a click on an installed one opens its page; ⋯ updates or uninstalls it.
 * One readable column; the catalog is read the first time Marketplace shows, and synced from its sources when nothing
 * is cached yet (a fresh desktop). Refresh syncs again; a source that failed shows one line with Retry.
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
  const [uninstallingId, setUninstallingId] = useState<string | null>(null)
  const [selectedListingKey, setSelectedListingKey] = useState<string | null>(null)
  const [registriesOpen, setRegistriesOpen] = useState(false)
  const [pending, setPending] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [catalogRequested, setCatalogRequested] = useState(false)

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
    if (tab !== 'marketplace' || catalogRequested) return
    setCatalogRequested(true)
    void (async () => {
      await loadCatalog()
      // Nothing cached yet (a fresh desktop, or a source just added): fetch the catalogs now.
      if (useExtensionsStore.getState().catalogListings.length === 0) await syncCatalog()
    })()
  }, [tab, catalogRequested, loadCatalog, syncCatalog])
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

  const run = async (summary: ExtensionSummary, task: () => Promise<unknown>) => {
    setPending(summary.record.extensionId)
    setError(null)
    try { await task() } catch (cause) { setError(extensionErrorText(cause)) } finally { setPending(null) }
  }
  const open = (extensionId: string) => {
    setError(null)
    setSelectedListingKey(null)
    selectExtension(extensionId)
  }
  const target = ({ record }: ExtensionSummary) => ({ extensionId: record.extensionId, expectedGeneration: record.generation })
  const actions: ExtensionActions = {
    pending,
    open,
    toggle: (summary, enabled) => void run(summary, () => setEnabled({ ...target(summary), enabled })),
    update: (summary) => {
      if (summary.record.pendingUpdate) { setInstallTarget({ kind: 'update', summary }); return }
      void run(summary, async () => {
        await update(target(summary))
        // One that asks for more waits for an answer: ask it now.
        const waiting = useExtensionsStore.getState().installed.find((row) => row.record.extensionId === summary.record.extensionId)
        if (waiting?.record.pendingUpdate) setInstallTarget({ kind: 'update', summary: waiting })
      })
    },
    rollback: (summary) => void run(summary, () => rollback(target(summary))),
    uninstall: (summary) => setUninstallingId(summary.record.extensionId)
  }
  /** One that needs an account or a key opens on its page, at that step. */
  const installDone = (extensionId: string) => {
    const summary = useExtensionsStore.getState().installed.find((row) => row.record.extensionId === extensionId)
    if (summary && missingSettingsOf(summary).length > 0) open(extensionId)
  }
  const dialogs = <>
    {installTarget && <ExtensionInstallModal target={installTarget} onClose={() => setInstallTarget(null)} onDone={installDone} />}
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

  if (selected) {
    return <section className="extensions-page settings-scope" aria-label="Extensions">
      <div className="extensions-page-body">
        <div className="extensions-content">
          <ExtensionDetailView key={selected.record.extensionId} summary={selected} actions={actions} error={error} onBack={() => { setError(null); selectExtension(null) }} />
        </div>
      </div>
      {dialogs}
    </section>
  }

  if (selectedListing) {
    return <section className="extensions-page settings-scope" aria-label="Extensions">
      <div className="extensions-page-body">
        <div className="extensions-content">
          <ExtensionListingView
            key={`${selectedListing.registryId}:${selectedListing.entry.id}`}
            listing={selectedListing}
            installed={installedById.get(selectedListing.entry.id)}
            actions={actions}
            stale={staleRegistryIds.includes(selectedListing.registryId)}
            onBack={() => setSelectedListingKey(null)}
            onInstall={() => setInstallTarget({ kind: 'registry', listing: selectedListing })}
          />
        </div>
      </div>
      {dialogs}
    </section>
  }

  const shownError = error ?? storeError
  return <section className="extensions-page settings-scope" aria-label="Extensions">
    <div className="extensions-page-body">
      <div className="extensions-content">
        <header className="extensions-head">
          <h1 className="settings-page-title">Extensions</h1>
          <Segmented value={tab} options={TABS} onChange={setChosenTab} ariaLabel="Show" />
          {tab === 'marketplace' && <button type="button" className="settings-icon-btn" data-action="refresh-catalog" title="Refresh catalog"
            aria-label="Refresh catalog" disabled={syncing} onClick={() => void syncCatalog()}><RefreshCw size={14} /></button>}
          <RowMenu label="More extension actions" items={[
            { label: 'Install local package…', action: 'install-local', onSelect: () => void installLocal() },
            { label: 'Manage sources…', action: 'manage-sources', onSelect: () => setRegistriesOpen(true) }
          ]} />
        </header>
        <SettingsSearch value={query} onChange={setQuery} ariaLabel={tab === 'installed' ? 'Search installed extensions' : 'Search the marketplace'} className="extensions-search" />
        {shownError && <p className="settings-status-bad extensions-error" role="alert">{shownError}</p>}

        {tab === 'installed' ? <InstalledList
          loaded={loaded}
          summaries={shownInstalled}
          filtered={query.trim() !== ''}
          actions={actions}
          onBrowse={() => setChosenTab('marketplace')}
        /> : <>
          {categories.length > 0 && <div className="extensions-categories" role="group" aria-label="Category">
            {[null, ...categories].map((name) => <button key={name ?? 'all'} type="button" className={`extensions-category${category === name ? ' on' : ''}`}
              aria-pressed={category === name} onClick={() => setCategory(name)}>{name ?? 'All'}</button>)}
          </div>}
          {syncErrorText && <p className="settings-status-bad extensions-error" role="alert" title={syncErrors.map((row) => row.message).join('\n')}>
            {syncErrorText} <button type="button" className="settings-btn" data-action="retry-sync" disabled={syncing} onClick={() => void syncCatalog()}>Retry</button>
          </p>}
          {staleRegistryIds.length > 0 && <p className="settings-status-warn extensions-error">The marketplace is out of date: installing waits until it refreshes.</p>}
          <SettingsGroup>
            {(catalogLoading || syncing) && listings.length === 0 ? <div className="extensions-loader"><DelayedLoader label="Loading extensions" /></div>
              : shownListings.length === 0 ? <p className="settings-muted extension-group-line">{query || category ? 'Nothing matches.' : 'Nothing listed yet.'}</p>
                : shownListings.map((listing) => <ListingRow key={`${listing.registryId}:${listing.entry.id}`} listing={listing}
                  installed={installedById.get(listing.entry.id)} actions={actions} stale={staleRegistryIds.includes(listing.registryId)}
                  onOpen={() => setSelectedListingKey(`${listing.registryId}:${listing.entry.id}`)}
                  onInstall={() => setInstallTarget({ kind: 'registry', listing })} />)}
          </SettingsGroup>
        </>}
      </div>
    </div>
    {dialogs}
    {registriesOpen && <ExtensionRegistriesModal onClose={() => setRegistriesOpen(false)} />}
  </section>
}

/** A click anywhere on a row that is not one of its controls. */
const onRowClick = (open: () => void) => (event: MouseEvent) => { if (!(event.target as HTMLElement).closest('button, a, input')) open() }

function InstalledList({ loaded, summaries, filtered, actions, onBrowse }: {
  loaded: boolean
  summaries: ExtensionSummary[]
  filtered: boolean
  actions: ExtensionActions
  onBrowse: () => void
}) {
  if (!loaded) return <div className="extensions-loader"><DelayedLoader label="Loading extensions" /></div>
  if (summaries.length === 0) {
    return filtered
      ? <p className="settings-muted extensions-empty">Nothing matches.</p>
      : <p className="settings-muted extensions-empty">No extensions yet. <button type="button" className="settings-btn" onClick={onBrowse}>Browse the marketplace</button></p>
  }
  return <SettingsGroup>
    {summaries.map((summary) => {
      const { record } = summary
      const open = () => actions.open(record.extensionId)
      const status = extensionStatusLine(summary)
      return <div key={record.extensionId} className="extension-listing-block extension-row-clickable" data-extension-id={record.extensionId} onClick={onRowClick(open)}>
        <SettingsRow className="extension-row"
          leading={<ExtensionLogo src={summary.iconDataUrl} name={record.manifest.name} />}
          title={<button type="button" className="extension-row-open" title={record.manifest.name} onClick={open}>{record.manifest.name}</button>}
          description={<span className={`extension-line${status.tone ? ` settings-status-${status.tone}` : ''}`} data-extension-status="" title={status.text}>{status.text}</span>}
          control={<>
            <ExtensionBotFaces botIds={summary.connectedBotIds} />
            {summary.missingSettings.length > 0 && record.status !== 'disabled' && record.status !== 'revoked' && <button type="button" className="settings-btn" data-action="set-up" aria-label={`Set up ${record.manifest.name}`} onClick={open}>Set up</button>}
            <ExtensionRowControls summary={summary} actions={actions} />
            <ExtensionSwitch summary={summary} actions={actions} />
          </>} />
      </div>
    })}
  </SettingsGroup>
}

function ListingRow({ listing, installed, actions, stale, onOpen, onInstall }: {
  listing: ExtensionCatalogListing
  /** The installed copy: its row opens its page and has its gear and ⋯. */
  installed?: ExtensionSummary
  actions: ExtensionActions
  stale: boolean
  onOpen: () => void
  onInstall: () => void
}) {
  const { entry, publisher } = listing
  const open = installed ? () => actions.open(entry.id) : onOpen
  const unavailable = listing.revoked || !listing.resolved || stale
  const screenshotCount = entry.screenshots?.length ?? 0
  return <div className="extension-listing-block extension-row-clickable" data-listing-id={entry.id}
    onClick={onRowClick(open)}>
    <SettingsRow className="extension-row"
      leading={<ExtensionLogo src={listing.iconDataUrl} name={entry.name} />}
      title={<button type="button" className="extension-row-open" onClick={open}>{entry.name}</button>}
      description={<span className="extension-line" title={entry.summary}>
        <span className="extension-publisher">{publisher.displayName} <TrustBadge tier={publisher.trustTier} /></span> · {entry.summary}
      </span>}
      control={installed
        ? <ExtensionRowControls summary={installed} actions={actions} />
        : <button type="button" className="settings-btn" data-action="install" disabled={unavailable}
          title={listing.revoked ? 'Withdrawn by its source' : !listing.resolved ? 'Not available for this computer' : undefined}
          aria-label={`Install ${entry.name}`} onClick={onInstall}>Install</button>}
    />
    {screenshotCount > 0 && (
      <ExtensionScreenshotStrip
        extensionId={entry.id}
        registryId={listing.registryId}
        name={entry.name}
        expectedCount={screenshotCount}
      />
    )}
  </div>
}

/** Marketplace preview page for one listing: logo, summary, preview screenshots and Details. */
function ExtensionListingView({ listing, installed, actions, stale, onBack, onInstall }: {
  listing: ExtensionCatalogListing
  installed?: ExtensionSummary
  actions: ExtensionActions
  stale: boolean
  onBack: () => void
  onInstall: () => void
}) {
  const { entry, publisher, resolved } = listing
  const unavailable = listing.revoked || !resolved || stale
  return <div className="extension-detail" data-listing-detail={entry.id}>
    <button type="button" className="settings-btn extension-back" onClick={onBack}><ArrowLeft size={14} />Marketplace</button>
    <header className="extension-detail-head">
      <ExtensionLogo src={listing.iconDataUrl} size="lg" name={entry.name} />
      <div className="extension-detail-title">
        <h2 className="settings-page-title">{entry.name}</h2>
        <MadeBy publisher={publisher.displayName} tier={publisher.trustTier} />
      </div>
      <div className="extension-detail-actions">
        {installed
          ? <ExtensionRowControls summary={installed} actions={actions} />
          : <button type="button" className="settings-btn" data-action="install" disabled={unavailable}
            title={listing.revoked ? 'Withdrawn by its source' : !resolved ? 'Not available for this computer' : undefined}
            onClick={onInstall}>Install</button>}
      </div>
    </header>
    <p className="extension-detail-desc">{entry.summary}</p>
    <ExtensionScreenshotGallery
      extensionId={entry.id}
      registryId={listing.registryId}
      name={entry.name}
      expectedCount={entry.screenshots?.length ?? 0}
    />
    {resolved && <ExtensionDetails authority={resolved.effectiveAuthority} version={resolved.version} />}
  </div>
}
