import { useEffect, useId, useMemo, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from 'react'
import type { ExtensionCatalogListing, ExtensionSummary } from '../../../shared/extensions/types'
import { useComputers } from '../../lib/computers'
import { extensionErrorText, extensionsOf, extensionsProfile, followExtensions, useExtensionsStore } from '../../stores/extensionsStore'
import { RowMenu } from '../integrations/RowMenu'
import { SettingsSearch } from '../settings/SettingsSearch'
import { Segmented } from '../settings/SettingsRow'
import { DelayedLoader } from '../ui/DelayedLoader'
import { ExtensionInstallModal, type ExtensionInstallTarget } from './ExtensionInstallModal'
import { ComputerChips, ComputerMenu, extensionComputers, installedOn, ShownComputerProvider, THIS_COMPUTER, useComputerExtensions, useEveryComputer, useShownComputer, type ExtensionComputer } from './extensionComputers'
import { ExtensionInstallOnModal, type ExtensionOffer } from './ExtensionInstallOnModal'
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

/** Where the page is: the same place on whichever computer it shows. */
interface Place {
  /** Until the person picks a tab: Installed when something is installed, else the marketplace. */
  tab: Tab | null
  query: string
  category: string | null
  pageTab: ExtensionPageTab
  /** The listing the page shows, of an extension that isn't installed. */
  listing: { registryId: string; extensionId: string } | null
}

/**
 * The Extensions rail page, the one place for everything about an extension: what is installed, the marketplace, and one
 * extension's page (`ExtensionPage`). A click on one opens its Overview, the gear its Settings. It shows this computer, or
 * another one that lets this one do everything, picked in the chips over the lists or beside an extension's tabs.
 */
export function ExtensionsPage() {
  const { devices } = useComputers()
  const [picked, setPicked] = useState<Pick<ExtensionComputer, 'node' | 'name'>>(THIS_COMPUTER)
  const [place, setPlace] = useState<Place>({ tab: null, query: '', category: null, pageTab: 'overview', listing: null })
  const selectExtension = useExtensionsStore((s) => s.selectExtension)
  const pendingPlace = useExtensionsStore((s) => s.pendingPlace)
  const consumePendingPlace = useExtensionsStore((s) => s.consumePendingPlace)
  const chipsScroll = useRef(0)
  const page = useRef<HTMLElement>(null)
  /** The control that switched computers is drawn again for the new one: the keyboard goes back to it. */
  const refocus = useRef<string | null>(null)

  useEffect(() => {
    if (!pendingPlace) return
    setPlace((was) => ({
      ...was,
      ...(pendingPlace.tab !== undefined ? { tab: pendingPlace.tab } : {}),
      ...(pendingPlace.category !== undefined ? { category: pendingPlace.category } : {}),
      ...(pendingPlace.pageTab !== undefined ? { pageTab: pendingPlace.pageTab } : {}),
      listing: null
    }))
    if (pendingPlace.extensionId !== undefined) selectExtension(pendingPlace.extensionId)
    consumePendingPlace()
  }, [pendingPlace, consumePendingPlace, selectExtension])

  const computers = useMemo(() => extensionComputers(devices, picked), [devices, picked])
  const computer = computers.find(({ node }) => node === picked.node)!
  const { node, away } = computer
  useEveryComputer(computers)
  useEffect(() => (node && !away ? followExtensions(node) : undefined), [node, away])
  // Leaving the page forgets the open extension: the rail item always comes back to the list.
  useEffect(() => () => selectExtension(null), [selectExtension])
  useEffect(() => {
    if (refocus.current) page.current?.querySelector<HTMLElement>(refocus.current)?.focus({ preventScroll: true })
    refocus.current = null
  }, [node])

  const show = (next: ExtensionComputer) => {
    if (next.node === node) return
    refocus.current = page.current?.querySelector('.extension-on') ? '.extension-on button' : `[data-computer="${next.node ?? 'this'}"]`
    if (place.listing) {
      selectExtension(place.listing.extensionId)
      setPlace({ ...place, listing: null })
    }
    setPicked({ node: next.node, name: next.name })
  }
  const shown = useMemo(() => ({ computer, computers }), [computer, computers])
  return <section ref={page} className="extensions-page settings-scope settings-pane" aria-label="Extensions">
    <ShownComputerProvider value={shown}>
      {/* A computer's dialogs, errors and running changes are its own. */}
      <ComputerExtensions key={node ?? ''} place={place} onPlace={(next) => setPlace((was) => ({ ...was, ...next }))} onShow={show} chipsScroll={chipsScroll} />
    </ShownComputerProvider>
  </section>
}

/**
 * The page for one computer. The catalogs shown are the cached ones; opening it also has the service there check those not
 * checked for a while.
 */
function ComputerExtensions({ place, onPlace, onShow, chipsScroll }: {
  place: Place
  onPlace: (next: Partial<Place>) => void
  onShow: (computer: ExtensionComputer) => void
  chipsScroll: RefObject<number>
}) {
  const { computer, computers, several } = useShownComputer()
  const { node, away, reason } = computer
  const store = extensionsOf(node)
  const installed = useComputerExtensions((s) => s.installed)
  const loaded = useComputerExtensions((s) => s.loaded)
  const listings = useComputerExtensions((s) => s.catalogListings)
  const catalogLoading = useComputerExtensions((s) => s.catalogLoading)
  const staleRegistryIds = useComputerExtensions((s) => s.staleRegistryIds)
  const storeError = useComputerExtensions((s) => s.error)
  const readError = useComputerExtensions((s) => s.readError)
  const catalogError = useComputerExtensions((s) => s.catalogError)
  const selectedId = useExtensionsStore((s) => s.selectedExtensionId)
  const selectExtension = useExtensionsStore((s) => s.selectExtension)
  const loadCatalog = useComputerExtensions((s) => s.loadCatalog)
  const syncCatalog = useComputerExtensions((s) => s.syncCatalog)
  const syncing = useComputerExtensions((s) => s.syncing)
  const syncErrors = useComputerExtensions((s) => s.syncErrors)
  const registries = useComputerExtensions((s) => s.registries)
  const setEnabled = useComputerExtensions((s) => s.setEnabled)
  const update = useComputerExtensions((s) => s.update)
  const rollback = useComputerExtensions((s) => s.rollback)
  const inspectLocal = useComputerExtensions((s) => s.inspectLocal)
  const loadAccounts = useComputerExtensions((s) => s.loadAccounts)

  const { query, category, pageTab, listing: openListing } = place
  /** A marketplace extension to put on this computer or others. */
  const [offer, setOffer] = useState<{ offer: ExtensionOffer; preset: boolean } | null>(null)
  const [installTarget, setInstallTarget] = useState<ExtensionInstallTarget | null>(null)
  /** Updates that ask for more than was approved, asked about one after another. */
  const [toApprove, setToApprove] = useState<ExtensionSummary[]>([])
  const [uninstallingId, setUninstallingId] = useState<string | null>(null)
  const [registriesOpen, setRegistriesOpen] = useState(false)
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set())
  /** `pending` as it is now, for Update all, which outlives the render that began it. */
  const running = useRef(new Set<string>())
  const [updatingAll, setUpdatingAll] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const tab: Tab = place.tab ?? (loaded && !readError && installed.length === 0 ? 'marketplace' : 'installed')

  // Whether the accounts still work, so a row can say one stopped. The service reuses an answer for a minute.
  const accountKeys = installed.flatMap(({ record, accounts }) => {
    const key = accounts.length > 0 && record.status !== 'disabled' && record.manifest.contributes?.settings?.find((setting) => setting.kind === 'accounts')?.key
    return key ? [`${record.extensionId} ${key}`] : []
  }).join('\n')
  useEffect(() => {
    if (away) return
    for (const row of accountKeys.split('\n').filter(Boolean)) {
      const [extensionId, key] = row.split(' ')
      void loadAccounts(extensionId!, key!, { check: true }).catch(() => undefined)
    }
  }, [away, accountKeys, loadAccounts])
  useEffect(() => {
    if (away) return
    void loadCatalog()
    void syncCatalog({ due: true })
  }, [away, loadCatalog, syncCatalog])
  const syncErrorText = syncErrors.length === 0 ? null
    : syncErrors.length === 1
      ? `${registries.find((registry) => registry.id === syncErrors[0].registryId)?.name ?? 'A source'} could not be refreshed: ${syncErrors[0].message}`
      : `${syncErrors.length} sources could not be refreshed.`

  const selected = selectedId ? installed.find((summary) => summary.record.extensionId === selectedId) : undefined
  const selectedListing = openListing ? listings.find((listing) => listing.registryId === openListing.registryId && listing.entry.id === openListing.extensionId) : undefined
  const installedById = useMemo(() => new Map(installed.map((summary) => [summary.record.extensionId, summary])), [installed])
  const uninstalling = uninstallingId ? installedById.get(uninstallingId) : undefined
  const categories = useMemo(() => {
    const names = new Set(listings.flatMap((listing) => listing.entry.categories ?? []))
    if (category) names.add(category)
    return [...names].sort()
  }, [listings, category])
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
    onPlace({ pageTab: at, listing: null })
    selectExtension(extensionId)
  }
  const target = ({ record }: ExtensionSummary) => ({ extensionId: record.extensionId, expectedGeneration: record.generation })
  const askFor = (summary: ExtensionSummary) => setToApprove((was) => [...was.filter((row) => row.record.extensionId !== summary.record.extensionId), summary])
  /** Updates it, unless it was updated meanwhile or is being changed. One that asks for more waits for an answer, now or from an earlier try: that is asked. */
  const updateOne = async (extensionId: string): Promise<string | null> => {
    const current = () => store.getState().installed.find((row) => row.record.extensionId === extensionId)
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
    uninstall: (summary) => setUninstallingId(summary.record.extensionId),
    ...(several ? { installElsewhere: (summary) => setOffer({ offer: offerOf(summary), preset: false }) } : {})
  }
  /** One that needs an account or a key opens at that step. */
  const installDone = (extensionId: string) => {
    const summary = store.getState().installed.find((row) => row.record.extensionId === extensionId)
    if (summary && missingSettingsOf(summary).length > 0) openAt(extensionId, 'settings')
  }
  const install = (listing: ExtensionCatalogListing) => {
    if (!several) { setInstallTarget({ kind: 'registry', listing }); return }
    const { entry, publisher, iconDataUrl, registryId } = listing
    setOffer({ offer: { registryId, extensionId: entry.id, name: entry.name, iconDataUrl, publisher: publisher.displayName, tier: publisher.trustTier }, preset: true })
  }
  const setUpOn = (on: ExtensionComputer, extensionId: string) => {
    setOffer(null)
    openAt(extensionId, 'settings')
    onShow(on)
  }
  const approving = installTarget ? undefined : toApprove[0]
  const dialogs = <>
    {installTarget && <ExtensionInstallModal target={installTarget} onClose={() => setInstallTarget(null)} onDone={installDone} />}
    {approving && <ExtensionInstallModal key={approving.record.extensionId} target={{ kind: 'update', summary: approving }} onDone={installDone}
      onClose={() => setToApprove((was) => was.filter((row) => row !== approving))} />}
    {offer && <ExtensionInstallOnModal offer={offer.offer} preset={offer.preset} onClose={() => setOffer(null)} onSetUp={(on) => setUpOn(on, offer.offer.extensionId)}
      onInstalled={(on) => {
        setOffer(null)
        const there = installedOn(on, offer.offer.extensionId)
        if (there && missingSettingsOf(there).length > 0) setUpOn(on, offer.offer.extensionId)
      }} />}
    {uninstalling && <ExtensionUninstallModal summary={uninstalling} onClose={() => setUninstallingId(null)} onDone={() => { if (selectedId === uninstallingId) selectExtension(null) }} />}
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

  // Nothing of a computer that can't be asked is shown as if it were so now.
  const blocked = reason ?? (node && readError && installed.length === 0 ? readError : undefined)
  const shownSummary = selected ?? (selectedListing && installedById.get(selectedListing.entry.id))
  const openId = selectedId ?? openListing?.extensionId
  // Open here and not installed on this computer (any more): its listing, or how another computer has it, says what it is.
  const elsewhere = openId && several && !shownSummary ? computers.map((each) => installedOn(each, openId)).find(Boolean) : undefined
  const listing = selectedListing ?? (several && !shownSummary ? listings.find((each) => each.entry.id === openId) : undefined)
  const waiting = !blocked && !loaded
  if (openId && (shownSummary || listing || elsewhere) && (several || shownSummary || selectedListing)) {
    const known = shownSummary ?? elsewhere
    const hasIt = !blocked && shownSummary !== undefined
    return <ExtensionsPane dialogs={dialogs}>
      <ExtensionPage key={openId} summary={hasIt || !listing || blocked || waiting ? known : undefined} listing={listing} tab={pageTab} onTab={(next) => onPlace({ pageTab: next })}
        state={blocked ? { text: blocked } : waiting ? 'loading' : hasIt || listing ? undefined : { text: `${known!.record.manifest.name} isn’t installed on ${node ? computer.name : 'this computer'}.` }}
        actions={actions} stale={listing !== undefined && staleRegistryIds.includes(listing.registryId)} error={error} onInstall={install}
        menu={<ComputerMenu extensionId={openId} onShow={onShow} onInstallElsewhere={known?.record.source.kind === 'local' ? undefined : () => {
          if (known) setOffer({ offer: offerOf(known), preset: false })
          else if (listing) install(listing)
        }} />}
        onBack={() => { setError(null); onPlace({ listing: null }); selectExtension(null) }} />
    </ExtensionsPane>
  }

  const shownError = error ?? storeError ?? readError ?? catalogError
  const lists = <>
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
      onBrowse={() => onPlace({ tab: 'marketplace' })}
    /> : <>
      {categories.length > 0 && <div className="extensions-categories" role="group" aria-label="Category">
        {[null, ...categories].map((name) => <button key={name ?? 'all'} type="button" className={`extensions-category${category === name ? ' on' : ''}`}
          aria-pressed={category === name} onClick={() => onPlace({ category: name })}>{name ?? 'All'}</button>)}
      </div>}
      {staleRegistryIds.length > 0 && !syncing && <p className="settings-status-warn extensions-error">The marketplace is out of date: installing waits until it refreshes.</p>}
      {(catalogLoading || syncing) && listings.length === 0 ? <div className="extensions-loader"><DelayedLoader label="Loading extensions" /></div>
        : shownListings.length === 0 ? <p className="settings-muted extensions-empty">{query || category ? 'Nothing matches.' : 'Nothing listed yet.'}</p>
          : <div className="extension-rows">{shownListings.map((listing) => <ListingRow key={`${listing.registryId}:${listing.entry.id}`} listing={listing}
            installed={installedById.get(listing.entry.id)} actions={actions} stale={staleRegistryIds.includes(listing.registryId)} onInstall={install}
            onOpen={() => { setError(null); onPlace({ pageTab: 'overview', listing: { registryId: listing.registryId, extensionId: listing.entry.id } }) }} />)}</div>}
    </>}
  </>
  return <ExtensionsPane dialogs={<>
    {dialogs}
    {registriesOpen && <ExtensionRegistriesModal onClose={() => setRegistriesOpen(false)} />}
  </>}>
    <div className="extensions-list">
      <header className="extensions-head">
        <h1>Extensions</h1>
        <Segmented value={tab} options={TABS} onChange={(next) => onPlace({ tab: next })} ariaLabel="Show" />
        <RowMenu label="More extension actions" iconSize={17} disabled={blocked !== undefined} items={[
          { label: 'Check for updates', action: 'check-updates', disabled: syncing, onSelect: () => void syncCatalog() },
          ...(node ? [] : [{ label: 'Install local package…', action: 'install-local', onSelect: () => void installLocal() }]),
          { label: 'Manage sources…', action: 'manage-sources', onSelect: () => setRegistriesOpen(true) }
        ]} />
      </header>
      <ComputerChips onShow={onShow} scroll={chipsScroll} />
      <SettingsSearch value={query} onChange={(next) => onPlace({ query: next })} ariaLabel={tab === 'installed' ? 'Search installed extensions' : 'Search the marketplace'} className="extensions-search" />
      {blocked ? <p className="settings-muted extensions-empty" role="status">{blocked}</p> : lists}
    </div>
  </ExtensionsPane>
}

/** An installed extension as an offer for other computers. */
const offerOf = ({ record, publisherName, iconDataUrl }: ExtensionSummary): ExtensionOffer => ({
  registryId: record.source.kind === 'registry' ? record.source.registryId : '', extensionId: record.extensionId, name: record.manifest.name, iconDataUrl,
  publisher: publisherName ?? record.manifest.publisher, tier: record.trustTier
})

/** The page's pane, which scrolls, and the dialogs over it. */
function ExtensionsPane({ children, dialogs }: { children: ReactNode; dialogs: ReactNode }) {
  return <>
    <div className="extensions-page-body">{children}</div>
    {dialogs}
  </>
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
  const { computer: { node, name } } = useShownComputer()
  if (!loaded) return <div className="extensions-loader"><DelayedLoader label="Loading extensions" /></div>
  if (summaries.length === 0) {
    return filtered
      ? <p className="settings-muted extensions-empty">Nothing matches.</p>
      : <p className="settings-muted extensions-empty">{node ? `No extensions on ${name} yet.` : 'No extensions yet.'} <button type="button" className="settings-btn" onClick={onBrowse}>Browse the marketplace</button></p>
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
  const { computer, computers } = useShownComputer()
  const having = installed ? [] : computers.filter((each) => each !== computer && !each.away && installedOn(each, entry.id)).map(({ name }) => name)
  return <div className="extension-listing" data-listing-id={entry.id}>
    <ExtensionRow logo={listing.iconDataUrl} name={entry.name} lineTitle={entry.summary} onOpen={installed ? () => actions.open(entry.id) : onOpen}
      line={<><span className="extension-publisher">{publisher.displayName} <TrustBadge tier={publisher.trustTier} /></span> · {entry.summary}</>}>
      {installed ? <ExtensionRowControls summary={installed} actions={actions} /> : <>
        {having.length > 0 && <span className="extension-elsewhere" title={having.join(', ')}>{having.length === 1 ? `On ${having[0]!.replace(/^This/, 'this')}` : `On ${having.length} others`}</span>}
        <InstallButton listing={listing} stale={stale} onInstall={onInstall} />
      </>}
    </ExtensionRow>
    <ExtensionScreenshotStrip extensionId={entry.id} registryId={listing.registryId} name={entry.name} expectedCount={entry.screenshots?.length ?? 0} />
  </div>
}
