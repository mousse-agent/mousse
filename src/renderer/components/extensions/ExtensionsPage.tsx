import { useEffect, useMemo, useState } from 'react'
import type { ExtensionCatalogListing, ExtensionSummary } from '../../../shared/extensions/types'
import { CircleCheck, RefreshCw } from '../../lib/icons'
import { useAppStore } from '../../stores/appStore'
import { extensionErrorText, useExtensionsStore } from '../../stores/extensionsStore'
import { RowMenu } from '../integrations/RowMenu'
import { SettingsSearch } from '../settings/SettingsSearch'
import { Segmented, SettingsGroup, SettingsRow, Switch } from '../settings/SettingsRow'
import { DelayedLoader } from '../ui/DelayedLoader'
import { ExtensionDetailView } from './ExtensionDetailView'
import { ExtensionInstallModal, type ExtensionInstallTarget } from './ExtensionInstallModal'
import { ExtensionRegistriesModal } from './ExtensionRegistriesModal'
import { ExtensionGlyph, matchesQuery, statusLabel, TrustBadge } from './extensionUi'
import '../../styles/settings.css'
import '../../styles/extensions.css'

type Tab = 'installed' | 'marketplace'

const TABS = [
  { value: 'installed' as const, label: 'Installed' },
  { value: 'marketplace' as const, label: 'Marketplace' }
]

/**
 * The Extensions rail page: installed extensions with their switches, the marketplace, and one extension's page.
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
  const inspectLocal = useExtensionsStore((s) => s.inspectLocal)
  const initialId = useAppStore((s) => s.extensionsInitialId)

  const [chosenTab, setChosenTab] = useState<Tab | null>(null)
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState<string | null>(null)
  const [installTarget, setInstallTarget] = useState<ExtensionInstallTarget | null>(null)
  const [registriesOpen, setRegistriesOpen] = useState(false)
  const [pending, setPending] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [catalogRequested, setCatalogRequested] = useState(false)

  // Until the person picks a tab: Installed when something is installed, else the marketplace.
  const tab: Tab = chosenTab ?? (loaded && installed.length === 0 ? 'marketplace' : 'installed')

  useEffect(() => { if (initialId) selectExtension(initialId) }, [initialId, selectExtension])
  // Leaving the page forgets the open extension: the rail item always comes back to the list.
  useEffect(() => () => selectExtension(null), [selectExtension])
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
  const installedIds = useMemo(() => new Set(installed.map((summary) => summary.record.extensionId)), [installed])
  const categories = useMemo(() => [...new Set(listings.flatMap((listing) => listing.entry.categories ?? []))].sort(), [listings])
  const shownInstalled = installed
    .filter((summary) => matchesQuery(query, summary.record.manifest.name, summary.record.manifest.description, summary.record.manifest.publisher))
    .sort((a, b) => a.record.manifest.name.localeCompare(b.record.manifest.name))
  const shownListings = listings
    .filter((listing) => !category || listing.entry.categories?.includes(category))
    .filter((listing) => matchesQuery(query, listing.entry.name, listing.entry.summary, listing.publisher.displayName))

  const toggle = async (summary: ExtensionSummary, enabled: boolean) => {
    setPending(summary.record.extensionId)
    setError(null)
    try {
      await setEnabled({ extensionId: summary.record.extensionId, expectedGeneration: summary.record.generation, enabled })
    } catch (cause) {
      setError(extensionErrorText(cause))
    } finally {
      setPending(null)
    }
  }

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
          <ExtensionDetailView key={selected.record.extensionId} summary={selected} onBack={() => selectExtension(null)} />
        </div>
      </div>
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
          pending={pending}
          onOpen={(id) => selectExtension(id)}
          onToggle={(summary, next) => void toggle(summary, next)}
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
                  installed={installedIds.has(listing.entry.id)} stale={staleRegistryIds.includes(listing.registryId)}
                  onInstall={() => setInstallTarget({ kind: 'registry', listing })} />)}
          </SettingsGroup>
        </>}
      </div>
    </div>
    {installTarget && <ExtensionInstallModal target={installTarget} onClose={() => setInstallTarget(null)} />}
    {registriesOpen && <ExtensionRegistriesModal onClose={() => setRegistriesOpen(false)} />}
  </section>
}

function InstalledList({ loaded, summaries, filtered, pending, onOpen, onToggle, onBrowse }: {
  loaded: boolean
  summaries: ExtensionSummary[]
  filtered: boolean
  pending: string | null
  onOpen: (extensionId: string) => void
  onToggle: (summary: ExtensionSummary, enabled: boolean) => void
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
      const status = statusLabel(record.status)
      const on = record.status !== 'disabled'
      const description = record.manifest.description ?? record.manifest.publisher
      return <SettingsRow key={record.extensionId} className="extension-row" data-extension-id={record.extensionId}
        leading={<ExtensionGlyph />}
        title={<button type="button" className="extension-row-open" onClick={() => onOpen(record.extensionId)}>
          {record.manifest.name}
          {status && <span className={`settings-status-${status.tone} extension-status`} title={record.failure?.message ?? record.revocation?.reason}>
            <span className="extension-status-dot" aria-hidden="true" />{status.text}
          </span>}
        </button>}
        description={<span className="extension-line" title={description}>{description}</span>}
        control={<Switch checked={on} label={record.manifest.name} disabled={pending === record.extensionId || record.status === 'revoked'}
          onChange={(next) => onToggle(summary, next)} />}
      />
    })}
  </SettingsGroup>
}

function ListingRow({ listing, installed, stale, onInstall }: {
  listing: ExtensionCatalogListing
  installed: boolean
  stale: boolean
  onInstall: () => void
}) {
  const { entry, publisher } = listing
  const unavailable = listing.revoked || !listing.resolved || stale
  return <SettingsRow className="extension-row" data-listing-id={entry.id}
    leading={<ExtensionGlyph />}
    title={entry.name}
    description={<span className="extension-line" title={entry.summary}>
      {publisher.displayName} <TrustBadge tier={publisher.trustTier} /> · {entry.summary}
    </span>}
    control={installed
      ? <CircleCheck size={16} className="settings-status-ok" aria-label="Installed" />
      : <button type="button" className="settings-btn" data-action="install" disabled={unavailable}
        title={listing.revoked ? 'Withdrawn by its source' : !listing.resolved ? 'Not available for this computer' : undefined}
        aria-label={`Install ${entry.name}`} onClick={onInstall}>Install</button>}
  />
}
