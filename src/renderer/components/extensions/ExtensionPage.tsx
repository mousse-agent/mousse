import { useId, useRef, type ReactNode } from 'react'
import type { EffectiveAuthority, ExtensionCatalogFeature, ExtensionCatalogListing, ExtensionFeatureIcon, ExtensionSummary, ExtensionTrustTier } from '../../../shared/extensions/types'
import {
  ArrowUpRight, Bell, BookOpen, Calendar, ChartHistogram, Check, ChevronLeft, Clock, Code2, Download, Edit, FileText, Folder, Globe, Image, Lock, Mail, MailSearch,
  MessageSquare, Monitor, Quill, Search, Send, SidebarRight, Tag, Users, type IconComponent
} from '../../lib/icons'
import { openExternalUrl } from '../pullRequestPanelLogic'
import { ExtensionScreenshotGallery } from './ExtensionScreenshots'
import { DelayedLoader } from '../ui/DelayedLoader'
import { useShownComputer } from './extensionComputers'
import { ExtensionSettings } from './ExtensionSettings'
import { AuthorityText, describeAuthority, ExtensionLogo, ExtensionMenu, extensionProblem, ExtensionSwitch, ExtensionUpdateButton, Maker, missingSettingsOf, updateOf, type ExtensionActions } from './extensionUi'

export type ExtensionPageTab = 'overview' | 'settings'

const FEATURE_ICONS: Record<ExtensionFeatureIcon, IconComponent> = {
  mail: Mail, 'mail-search': MailSearch, search: Search, write: Quill, send: Send, tag: Tag, calendar: Calendar, clock: Clock, file: FileText, folder: Folder,
  image: Image, chat: MessageSquare, people: Users, bell: Bell, check: Check, chart: ChartHistogram, globe: Globe, lock: Lock, download: Download, code: Code2
}
/** By `AuthorityLine.key`. */
const ACCESS_ICONS: Record<string, IconComponent> = {
  local: Monitor, network: Globe, secrets: Lock, skills: BookOpen, sidePanel: SidebarRight, 'sidePanel:media': SidebarRight, 'sidePanel:keepAlive': SidebarRight,
  'agent:summon-panel': SidebarRight, 'workspace:read': Folder, 'workspace:write': Edit
}

/** A source names its own icons: one not in the table, `constructor` too, is a check. */
const iconIn = (icons: Record<string, IconComponent>, name = ''): IconComponent => (Object.hasOwn(icons, name) ? icons[name]! : Check)

/** What the page says about an extension, from its listing or, without one, from its own package. */
interface PageFacts {
  name: string
  iconDataUrl?: string
  publisher: string
  tier: ExtensionTrustTier
  category?: string
  summary?: string
  description?: string
  features: ExtensionCatalogFeature[]
  examples: string[]
  /** What is new, and in which version when that is one still to come. */
  news?: { text: string; version?: string }
  authority?: EffectiveAuthority
  version?: string
  updated?: string
  license?: string
  website?: string
  screenshotCount: number
}

/** A package's own description longer than this goes under the pictures instead of the name. */
const SUMMARY_MAX = 160

function installedFacts(summary: ExtensionSummary): PageFacts {
  const { record: { manifest, trustTier, approvedAuthority, version }, listing } = summary
  const update = updateOf(summary)
  const long = (manifest.description?.length ?? 0) > SUMMARY_MAX
  return {
    name: manifest.name,
    iconDataUrl: summary.iconDataUrl,
    publisher: summary.publisherName ?? manifest.publisher,
    tier: trustTier,
    category: listing?.categories?.[0],
    summary: listing?.summary ?? (long ? undefined : manifest.description),
    description: listing?.description ?? (long ? manifest.description : undefined),
    features: listing?.features ?? (manifest.highlights ?? []).map((title) => ({ title })),
    examples: listing?.examples ?? [],
    news: update ? (update.notes ? { text: update.notes, version: update.version } : undefined) : listing?.notes ? { text: listing.notes } : undefined,
    authority: approvedAuthority,
    version,
    updated: listing?.publishedAt,
    license: listing?.license ?? manifest.license,
    website: listing?.homepageUrl ?? manifest.homepage,
    screenshotCount: summary.screenshotCount ?? 0
  }
}

function listingFacts({ entry, publisher, resolved, iconDataUrl }: ExtensionCatalogListing): PageFacts {
  const release = entry.versions.find((row) => row.version === resolved?.version)
  return {
    name: entry.name,
    iconDataUrl,
    publisher: publisher.displayName,
    tier: publisher.trustTier,
    category: entry.categories?.[0],
    summary: entry.summary,
    description: entry.description,
    features: entry.features ?? [],
    examples: entry.examples ?? [],
    news: release?.notes ? { text: release.notes } : undefined,
    authority: resolved?.effectiveAuthority,
    version: resolved?.version,
    updated: release?.publishedAt,
    license: entry.license,
    website: entry.homepageUrl,
    screenshotCount: entry.screenshots?.length ?? 0
  }
}

/**
 * One extension's page, installed or not: what it is and does (Overview), and for an installed one its accounts, who can
 * use it and its settings (Settings). What its maker didn't say is left out, heading and all.
 */
export function ExtensionPage({ summary, listing, tab, onTab, state, menu, actions, stale, error, onBack, onInstall }: {
  /** The installed copy, when there is one. */
  summary?: ExtensionSummary
  /** Its listing, when the page was opened from the Marketplace. */
  listing?: ExtensionCatalogListing
  tab: ExtensionPageTab
  onTab: (tab: ExtensionPageTab) => void
  /** Why nothing of it on the shown computer can be, only what it is: that computer can't be asked, or doesn't have it. */
  state?: 'loading' | { text: string }
  /** The menu that picks the computer. */
  menu?: ReactNode
  actions: ExtensionActions
  /** Its source is out of date: installing waits. */
  stale: boolean
  error: string | null
  onBack: () => void
  onInstall: (listing: ExtensionCatalogListing) => void
}) {
  const facts = summary ? installedFacts(summary) : listing ? listingFacts(listing) : null
  const panelId = useId()
  if (!facts) return null
  const extensionId = summary?.record.extensionId ?? listing!.entry.id
  const problem = summary && !state && extensionProblem(summary)
  const shown = summary ? tab : 'overview'
  const has = summary !== undefined && !state
  return <div className="extension-page" data-extension-page={extensionId}>
    <button type="button" className="extension-back" data-action="back" onClick={onBack}><ChevronLeft size={15} aria-hidden="true" />Extensions</button>
    <header className="extension-page-head">
      <ExtensionLogo src={facts.iconDataUrl} size="xl" name={facts.name} />
      <div className="extension-page-title">
        <h1>{facts.name}</h1>
        {facts.summary && <p>{facts.summary}</p>}
        <span className="extension-page-meta"><Maker publisher={facts.publisher} tier={facts.tier} />{facts.category && ` · ${facts.category}`}</span>
      </div>
      {!state && <div className="extension-page-actions">
        {summary ? <>
          <ExtensionUpdateButton summary={summary} actions={actions} page />
          {shown === 'overview' && missingSettingsOf(summary).length > 0 && <button type="button" className="settings-btn" data-action="set-up" onClick={() => onTab('settings')}>Set up</button>}
          <ExtensionMenu summary={summary} actions={actions} page />
          <ExtensionSwitch summary={summary} actions={actions} />
        </> : <InstallButton listing={listing!} stale={stale} onInstall={onInstall} page />}
      </div>}
    </header>
    {problem && <p className={`extension-page-line settings-status-${problem.tone}`} role="status">{problem.text}</p>}
    {error && <p className="extension-page-line settings-status-bad" role="alert">{error}</p>}
    <div className="extension-page-bar">{has && <PageTabs tab={tab} onTab={onTab} panelId={panelId} />}{menu}</div>
    {state === 'loading' ? <div className="extensions-loader"><DelayedLoader label="Loading extensions" /></div>
      : state ? <p className="extension-page-line settings-muted" role="status">{state.text}</p>
      : <div {...(summary ? { id: panelId, role: 'tabpanel', 'aria-label': shown === 'overview' ? 'Overview' : 'Settings' } : {})}
      className={shown === 'overview' ? 'extension-overview' : 'extension-settings'} {...(summary && shown === 'settings' ? { 'data-extension-detail': extensionId } : {})}>
      {summary && shown === 'settings'
        ? <ExtensionSettings summary={summary} />
        : <Overview extensionId={extensionId} registryId={summary ? undefined : listing!.registryId} facts={facts} />}
    </div>}
  </div>
}

/** Install, for a listing this computer doesn't have: the lit button on its page (`page`), an icon and its word in a list. */
export function InstallButton({ listing, stale, onInstall, page = false }: { listing: ExtensionCatalogListing; stale: boolean; onInstall: (listing: ExtensionCatalogListing) => void; page?: boolean }) {
  const { place, several } = useShownComputer()
  const why = listing.revoked ? 'Withdrawn by its source' : !listing.resolved ? `Not available for ${place}` : stale ? 'The marketplace is out of date' : undefined
  return <button type="button" className={page ? 'extension-primary' : 'extension-quiet-btn'} data-action="install" disabled={why !== undefined && !several} title={why}
    aria-label={`Install ${listing.entry.name}`} onClick={() => onInstall(listing)}><Download size={page ? 16 : 15} aria-hidden="true" /><span>Install</span></button>
}

const TABS: Array<{ value: ExtensionPageTab; label: string }> = [{ value: 'overview', label: 'Overview' }, { value: 'settings', label: 'Settings' }]

function PageTabs({ tab, onTab, panelId }: { tab: ExtensionPageTab; onTab: (tab: ExtensionPageTab) => void; panelId: string }) {
  const buttons = useRef<HTMLDivElement>(null)
  return <div ref={buttons} className="extension-tabs" role="tablist" aria-label="Pages" onKeyDown={(event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    const next = tab === 'overview' ? 'settings' : 'overview'
    onTab(next)
    buttons.current?.querySelector<HTMLButtonElement>(`[data-tab="${next}"]`)?.focus()
  }}>
    {TABS.map(({ value, label }) => <button key={value} type="button" role="tab" data-tab={value} className={`ui-tab${tab === value ? ' active' : ''}`}
      aria-selected={tab === value} aria-controls={panelId} tabIndex={tab === value ? 0 : -1} onClick={() => onTab(value)}>{label}</button>)}
  </div>
}

function Overview({ extensionId, registryId, facts }: { extensionId: string; registryId: string | undefined; facts: PageFacts }) {
  const paragraphs = (facts.description ?? '').split(/\n\s*\n/).map((text) => text.trim()).filter(Boolean)
  const { place } = useShownComputer()
  const access = facts.authority ? describeAuthority(facts.authority, place) : []
  const website = websiteOf(facts.website)
  const updated = facts.updated ? new Date(facts.updated).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' }) : undefined
  return <>
    <ExtensionScreenshotGallery key={extensionId} extensionId={extensionId} registryId={registryId} name={facts.name} expectedCount={facts.screenshotCount} />
    <div className="extension-overview-columns">
      <div className="extension-overview-main">
        {paragraphs.map((text, index) => <p key={index} className="extension-lead">{text}</p>)}
        {facts.features.length > 0 && <Part title="What it can do">
          <ul className="extension-features">{facts.features.map(({ title, detail, icon }, index) => {
            const Icon = iconIn(FEATURE_ICONS, icon)
            return <li key={index}><Icon size={18} aria-hidden="true" /><span><b>{title}</b>{detail && <span>{detail}</span>}</span></li>
          })}</ul>
        </Part>}
        {facts.examples.length > 0 && <Part title="Try asking">
          <ul className="extension-examples">{facts.examples.map((text, index) => <li key={index}>{text}</li>)}</ul>
        </Part>}
      </div>
      <aside className="extension-overview-side">
        {facts.news && <Part title="What’s new" note={facts.news.version}><p className="extension-news">{facts.news.text}</p></Part>}
        {access.length > 0 && <Part title="Access">
          <ul className="extension-access">{access.map((line) => {
            const Icon = iconIn(ACCESS_ICONS, line.key)
            return <li key={line.key} data-authority={line.key}><Icon size={15} aria-hidden="true" /><span><AuthorityText line={line} /></span></li>
          })}</ul>
        </Part>}
        {(facts.version || website || facts.license) && <Part title="Information">
          <dl className="extension-info">
            {facts.version && <div><dt>Version</dt><dd>{facts.version}</dd></div>}
            {updated && <div><dt>Updated</dt><dd>{updated}</dd></div>}
            {facts.license && <div><dt>License</dt><dd>{facts.license}</dd></div>}
            {website && <div><dt>Website</dt><dd><button type="button" className="extension-account-link" title={website.href} onClick={() => openExternalUrl(website.href)}>
              <span>{website.hostname.replace(/^www\./, '')}</span><ArrowUpRight size={13} aria-hidden="true" /></button></dd></div>}
          </dl>
        </Part>}
      </aside>
    </div>
  </>
}

/** The maker's site, when it is a plain https address. */
function websiteOf(url: string | undefined): URL | undefined {
  if (!url || !URL.canParse(url)) return undefined
  const parsed = new URL(url)
  return parsed.protocol === 'https:' && !parsed.username && !parsed.password ? parsed : undefined
}

function Part({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  const id = useId()
  return <section aria-labelledby={id}><h2 id={id}>{title}{note && <span>{note}</span>}</h2>{children}</section>
}
