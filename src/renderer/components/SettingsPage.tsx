import { findListedModel } from '../../shared/modelChoice'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { applyAcrylicIntensity, persistLinuxAcrylicIntensity } from '../lib/acrylicIntensity'
import { applyAppGlass } from '../lib/appGlass'
import { applyFrostedComposer, createFrostedComposerSaver } from '../lib/frostedComposer'
import { Activity, ArrowLeft, Bot, FlaskConical, Folder, GitBranch, Keyboard, Laptop, MessagesSquare, Monitor, Network, Palette, PictureInPicture, Plug, Server, Settings, ShieldCheck, Sparkles, VolumeHigh } from '../lib/icons'
import { SettingsPageTitle } from './settings/SettingsRow'
import { ChatWallpaper } from './ChatWallpaper'
import { SettingsSearch } from './settings/SettingsSearch'
import { DelayedLoader } from './ui/DelayedLoader'
import { landOnSettingsAnchor, searchIndex, searchSettings, settingsSectionFor, type SettingsSearchResult, type SettingsSectionId } from '../lib/settingsSearch'
import type {
  FrostedComposerSlider,
  MousseSettings,
  MousseSettingsUpdate,
  SettingsOptions
} from '../../shared/settings'
import { listingServes, selectionFromListing } from '../../shared/providerInstances'
import { useAppStore } from '../stores/appStore'
import { useLocalProjects } from '../hooks/useLocalProjects'
import { onProviderListingsChanged } from '../lib/providerSnapshots'
import { ProvidersSettings } from './providers/ProvidersSettings'
import { SpeechSettings } from '../speech/SpeechSettings'
import { DevicesSettings } from './netEngine/DevicesSettings'
import { ThisComputerSection } from './netEngine/ThisComputerSection'
import { ActivitySection } from './ActivitySection'
import { ACCOUNT_SECTION, takePendingSettingsAnchor, takePendingSettingsSection } from '../lib/settingsNavigation'
import { StorageSettings } from './StorageSettings'
import { AgentsSettings } from './settings/AgentsSettings'
import { GuardrailsSettings } from './settings/GuardrailsSettings'
import { ComputerUseSettings } from './settings/ComputerUseSettings'
import { ProjectsSettings } from './settings/ProjectsSettings'
import { SourceControlSettings } from './settings/SourceControlSettings'
import { GeneralSettings } from './settings/GeneralSettings'
import { LabsSettings } from './settings/LabsSettings'
import { AppearanceSettings } from './settings/AppearanceSettings'
import { ChatSettings } from './settings/ChatSettings'
import { DownloadsIndicator } from './downloads/DownloadsIndicator'
import { WindowCaptionButtons } from './WindowCaptionButtons'
import { SkillsMcpSettings } from './settings/SkillsMcpSettings'
import { PillSettings } from './settings/PillSettings'
import { ShortcutsSettings } from './settings/ShortcutsSettings'
import { createIntegrationPlatformClient } from '../services/integrationPlatformClient'
import { confirmNavigation } from '../services/navigationGuards'
import { useStorageReviewPending } from '../lib/storageReview'
import '../styles/settings.css'

const SETTINGS_SECTIONS = [
  { id: 'general', label: 'General', icon: Settings, hue: 0, group: 'App', keywords: ['permission', 'runs', 'notification', 'sound', 'alert', 'completion', 'update', 'version', 'about'] },
  { id: 'appearance', label: 'Appearance', icon: Palette, hue: 1, group: 'App', keywords: ['theme', 'dark', 'light', 'acrylic', 'glass', 'accent', 'color', 'project colors', 'tint', 'font', 'window', 'motion', 'animation'] },
  { id: 'chat', label: 'Chat', icon: MessagesSquare, hue: 5, group: 'App', keywords: ['chat', 'conversation', 'composer', 'width', 'replies', 'streaming', 'math', 'latex'] },
  { id: 'speech', label: 'Speech', icon: VolumeHigh, hue: 3, group: 'App', keywords: ['voice', 'read aloud', 'dictation', 'microphone', 'noise', 'speed'] },
  { id: 'pill', label: 'Pill', icon: PictureInPicture, hue: 1, group: 'App', keywords: ['floating', 'quick chat', 'voice chat', 'dictate', 'meeting notes', 'desktop shortcuts', 'global shortcuts', 'always on top'] },
  { id: 'shortcuts', label: 'Shortcuts', icon: Keyboard, hue: 2, group: 'App', keywords: ['keyboard', 'keys', 'keybindings', 'hotkeys', 'rebind', 'command palette', 'accelerator', 'reset'] },
  { id: 'providers', label: 'Providers', icon: Plug, hue: 4, group: 'Agents', keywords: ['api key', 'subscription', 'claude', 'codex', 'openai', 'login', 'sign in', 'account', 'cache', 'update', 'telemetry'] },
  { id: 'agents', label: 'Agents', icon: Bot, hue: 1, group: 'Agents', keywords: ['main agent', 'orchestrator', 'model', 'title', 'subagent', 'cli', 'headless', 'claude code', 'codex', 'context', 'compaction', 'tokens', 'agent access', 'answer approvals', 'bot', 'experimental', 'worktree', 'subagent worktree'] },
  { id: 'guardrails', label: 'Guardrails', icon: ShieldCheck, hue: 5, group: 'Agents', keywords: ['limits', 'goal', 'chain', 'loop', 'pause', 'nudge', 'bot messages', 'ping-pong', 'automations', 'schedules', 'background commands', 'watchers', 'timeout'] },
  { id: 'integrations', label: 'Skills & MCP', icon: Sparkles, hue: 6, group: 'Agents', keywords: ['skills', 'mcp', 'integrations', 'tools', 'web search', 'exa', 'parallel', 'servers', 'skill defaults'] },
  { id: 'computer', label: 'Computer use', icon: Monitor, hue: 3, group: 'Agents', keywords: ['computer use', 'cua', 'cua driver', 'desktop', 'apps', 'screen', 'click', 'automation'] },
  { id: 'connections', label: 'Devices', icon: Laptop, hue: 2, group: 'Connections', keywords: ['devices', 'network', 'pair', 'remote', 'invitation', 'ssh'] },
  { id: 'this-computer', label: 'This computer', icon: Network, hue: 6, group: 'Connections', keywords: ['who can connect', 'inbound', 'reach', 'work here', 'sharing', 'permissions', 'tailscale', 'tunnel', 'relay', 'port forward'] },
  { id: 'projects', label: 'Projects', icon: Folder, hue: 3, group: 'Workspace', keywords: ['project settings', 'checkouts', 'workspace', 'permissions', 'quick actions', 'default model'] },
  { id: 'source-control', label: 'Source control', icon: GitBranch, hue: 4, group: 'Workspace', keywords: ['github', 'gh', 'git', 'clone', 'repository', 'repositories', 'account', 'sign in', 'login'] },
  { id: 'storage', label: 'Storage', icon: Server, hue: 0, group: 'System', keywords: ['delete', 'retention', 'disk', 'worktree', 'usage', 'cleanup', 'browser', 'space'] },
  { id: 'activity', label: 'Activity', icon: Activity, hue: 5, group: 'System', keywords: ['heatmap', 'lines', 'tokens', 'history'] },
  { id: 'labs', label: 'Labs', icon: FlaskConical, hue: 3, group: 'System', keywords: ['experimental', 'profiler', 'memory', 'ram', 'cpu', 'diagnostics', 'heap', 'leak'] }
] as const satisfies ReadonlyArray<{ id: SettingsSectionId; label: string; icon: unknown; hue: number; group: string; keywords: readonly string[] }>

const VISIBLE_SETTINGS_SECTIONS = SETTINGS_SECTIONS

/** Words that find Devices, where Mousse Plus sign-in sits at the top. */
const PLUS_KEYWORDS = ['mousse plus', 'sign in', 'login', 'account', 'phone']

/** Section ids from before the redesign, still sent by links and other surfaces. */
const LEGACY_SETTINGS_SECTIONS: Record<string, SettingsSectionId> = {
  notifications: 'general',
  updates: 'general',
  context: 'agents',
  orchestrator: 'agents',
  tools: 'integrations',
  skills: 'integrations'
}

const settingsSectionId = (value: unknown): SettingsSectionId | undefined => {
  // The Account page is gone: the account is Mousse Plus, at the top of Devices.
  if (value === 'account' || value === 'profile') return ACCOUNT_SECTION
  return SETTINGS_SECTIONS.find((section) => section.id === value)?.id ??
    (typeof value === 'string' && Object.hasOwn(LEGACY_SETTINGS_SECTIONS, value) ? LEGACY_SETTINGS_SECTIONS[value] : undefined)
}

const CONTEXT_COMPACTION_HASH = '#settings-context-compaction'
/** Where the old 'context' section and the compaction link land. */
const CONTEXT_COMPACTION_ANCHOR = 'agents-context-compaction'

/** A setting to bring into view once its page shows it; `seq` makes picking the same result again count. */
interface PendingAnchor { anchor: string; seq: number }

/** The pages the search lists; Devices also answers to account words, for Mousse Plus. */
const SEARCH_PAGES = VISIBLE_SETTINGS_SECTIONS.map((section) =>
  section.id === 'connections' ? { ...section, keywords: [...section.keywords, ...PLUS_KEYWORDS] } : section)

export function SettingsPage() {
  const settingsOpen = useAppStore((s) => s.settingsOpen)
  const profileId = useAppStore((s) => s.profileId)
  // Unmount old personal state and event subscriptions at the profile boundary.
  return settingsOpen ? <ProfileSettingsPage key={profileId} profileId={profileId} /> : null
}

function ProfileSettingsPage({ profileId }: { profileId: string }) {
  const settingsOpen = useAppStore((s) => s.settingsOpen)
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen)
  const projects = useLocalProjects()
  const [integrationProject, setIntegrationProject] = useState('')
  const integrationClient = useMemo(() => createIntegrationPlatformClient(window.mousse.platformRequest), [])

  const [settings, setSettings] = useState<MousseSettings | null>(null)
  const [options, setOptions] = useState<SettingsOptions | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)

  const [restartRequired, setRestartRequired] = useState(false)

  // Opening at the old 'context' section, or with the compaction hash, focuses the compaction select on Agents.
  const [initial] = useState(() => {
    const request = window.location.hash === CONTEXT_COMPACTION_HASH ? 'context' : takePendingSettingsSection()
    return { request, anchor: request === 'context' ? CONTEXT_COMPACTION_ANCHOR : takePendingSettingsAnchor() }
  })
  // A setting that moved, asked for by its old page and anchor, opens the page it is on now.
  const [selectedSection, setActiveSection] = useState<SettingsSectionId>(() => settingsSectionFor(settingsSectionId(initial.request) ?? 'general', initial.anchor))
  const anchorSeq = useRef(0)
  const [pendingAnchor, setPendingAnchor] = useState<PendingAnchor | null>(() => initial.anchor ? { anchor: initial.anchor, seq: 0 } : null)
  /** Why a search result's setting is not on its page; `focus` when nothing else took focus. */
  const [anchorNote, setAnchorNote] = useState<{ text: string; focus: boolean } | null>(null)
  const activeSection: SettingsSectionId = selectedSection
  useEffect(() => {
    const openSection = (event: Event) => {
      const requested = (event as CustomEvent).detail
      const section = settingsSectionId(requested)
      if (section) {
        takePendingSettingsSection()
        const anchor = takePendingSettingsAnchor()
        setAnchorNote(null)
        if (requested === 'context' || window.location.hash === CONTEXT_COMPACTION_HASH) {
          setPendingAnchor({ anchor: CONTEXT_COMPACTION_ANCHOR, seq: ++anchorSeq.current })
        } else if (anchor) {
          setPendingAnchor({ anchor, seq: ++anchorSeq.current })
        }
        setActiveSection(settingsSectionFor(section, anchor))
      }
    }
    window.addEventListener('mousse:settings-section', openSection)
    return () => window.removeEventListener('mousse:settings-section', openSection)
  }, [])

  // A search result (or the compaction link) lands on its setting once the page shows it. A setting
  // the page does not show (it needs a model, a sign-in…) lands on what it needs, with a line saying why.
  const contentRef = useRef<HTMLDivElement>(null)
  const noteRef = useRef<HTMLParagraphElement>(null)
  const settingsReady = Boolean(settings && options)
  useEffect(() => {
    const root = contentRef.current
    if (!pendingAnchor || !settingsReady || !root) return
    return landOnSettingsAnchor(root, pendingAnchor.anchor, {
      onMissing: (text, focused) => setAnchorNote({ text, focus: !focused }),
      onFound: () => setAnchorNote(null),
      onDone: () => {
        setPendingAnchor((current) => (current === pendingAnchor ? null : current))
        if (pendingAnchor.anchor === CONTEXT_COMPACTION_ANCHOR && window.location.hash === CONTEXT_COMPACTION_HASH) {
          window.history.replaceState(null, '', window.location.pathname + window.location.search)
        }
      }
    })
  }, [pendingAnchor, activeSection, settingsReady])
  useEffect(() => {
    if (anchorNote?.focus) noteRef.current?.focus()
  }, [anchorNote])

  const refreshProviderData = useCallback(async () => {
    const opts = await window.mousse.settings.getOptions()
    setOptions(opts)
    return { opts }
  }, [])

  // Only settings and provider data gate the page; Skills & MCP loads its own data.
  const loadSettings = useCallback(() => {
    setLoadError(null)
    setSettings(null)
    setOptions(null)
    Promise.all([window.mousse.settings.get(), refreshProviderData()])
      .then(([s]) => {
        setSettings(s)
      })
      .catch(() => {
        setLoadError('Could not load settings. Try restarting the app.')
      })
  }, [refreshProviderData])

  useEffect(() => {
    if (!settingsOpen) return
    setRestartRequired(false)
    loadSettings()
  }, [settingsOpen, loadSettings])

  useEffect(() => {
    if (!settingsOpen) return
    const unsub = onProviderListingsChanged(() => {
      void refreshProviderData()
    })
    return unsub
  }, [settingsOpen, refreshProviderData])

  // External theme changes must reach the copy later saves start from. So must the pill's: the tray's Show turns it on
  // while Settings › Pill may be open.
  useEffect(() => {
    if (!settingsOpen) return
    return window.mousse.settings.onChanged?.((next) => {
      if (!next?.appearance) return
      setSettings((current) => {
        if (!current) return current
        const { theme, userTheme, userThemes } = next.appearance!
        return { ...current, appearance: { ...current.appearance, theme, userTheme, userThemes }, pill: next.pill }
      })
    })
  }, [settingsOpen])

  const updateSettings = useCallback(
    async (partial: MousseSettingsUpdate) => {
      const prevAcrylic = settings?.appearance.acrylic

      const updated = await window.mousse.settings.set(partial)
      setSettings(updated)

      const nextAcrylic = partial.appearance?.acrylic
      // Intensity / theme color changes apply live; only acrylic on/off may need a restart
      // when Windows refuses live material changes.
      if (nextAcrylic === undefined || nextAcrylic === prevAcrylic) {
        if (partial.appearance) {
          void window.mousse.window.syncBackground()
        }
        return
      }

      const applied = await window.mousse.window.syncBackground()
      const { platform } = await window.mousse.app.getInfo()
      setRestartRequired(platform === 'win32' && !applied)
    },
    [settings]
  )

  /** React maps range onChange to continuous input; debounce IPC so the thumb does not snap. */
  const intensityCommitTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const intensityCommitGen = useRef(0)
  useEffect(
    () => () => {
      if (intensityCommitTimer.current) clearTimeout(intensityCommitTimer.current)
    },
    []
  )

  const previewAcrylicIntensity = useCallback((acrylicIntensity: number) => {
    applyAcrylicIntensity(acrylicIntensity)
    setSettings((prev) =>
      prev
        ? {
            ...prev,
            appearance: { ...prev.appearance, acrylicIntensity }
          }
        : prev
    )
  }, [])

  const commitAcrylicIntensity = useCallback((acrylicIntensity: number) => {
    if (intensityCommitTimer.current) clearTimeout(intensityCommitTimer.current)
    const gen = ++intensityCommitGen.current
    intensityCommitTimer.current = setTimeout(() => {
      intensityCommitTimer.current = null
      const save = window.mousse.platform === 'linux'
        ? persistLinuxAcrylicIntensity(acrylicIntensity)
        : window.mousse.settings.set({ appearance: { ...settings!.appearance, acrylicIntensity } })
      void save
        .then((updated) => {
          // Drop stale responses if the user kept dragging.
          if (gen !== intensityCommitGen.current) return
          setSettings(updated)
          void window.mousse.window.syncBackground()
        })
    }, 120)
  }, [settings])

  /** In-app glass slider: applied at once, saved after the slider rests. Only the changed field is sent, so a slow save
   * cannot undo another change. */
  const appGlassTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (appGlassTimer.current) clearTimeout(appGlassTimer.current) }, [])
  const previewAppGlassIntensity = useCallback((appGlassIntensity: number) => {
    applyAppGlass(true, appGlassIntensity)
    setSettings((prev) => (prev ? { ...prev, appearance: { ...prev.appearance, appGlassIntensity } } : prev))
  }, [])
  const commitAppGlassIntensity = useCallback((appGlassIntensity: number) => {
    if (appGlassTimer.current) clearTimeout(appGlassTimer.current)
    appGlassTimer.current = setTimeout(() => {
      appGlassTimer.current = null
      void window.mousse.settings.set({ appearance: { appGlassIntensity } } as MousseSettingsUpdate)
    }, 120)
  }, [])

  /** Frosted composer sliders: the same live preview and debounced save as glass intensity. */
  // Created in an effect so a StrictMode remount gets a fresh one. Closing Settings mid-drag still saves the last value.
  const frostedSaver = useRef<ReturnType<typeof createFrostedComposerSaver<MousseSettings>> | null>(null)
  useEffect(() => {
    // Only the changed fields: the daemon merges them, so a slow save cannot undo another change.
    const saver = createFrostedComposerSaver((patch) => window.mousse.settings.set({ appearance: patch } as MousseSettingsUpdate), setSettings)
    frostedSaver.current = saver
    return () => {
      saver.dispose()
      if (frostedSaver.current === saver) frostedSaver.current = null
    }
  }, [])

  const previewFrostedComposer = useCallback((key: FrostedComposerSlider, value: number) => {
    setSettings((prev) => {
      if (!prev) return prev
      const appearance = { ...prev.appearance, [key]: value }
      applyFrostedComposer(appearance)
      return { ...prev, appearance }
    })
  }, [])

  const commitFrostedComposer = useCallback((key: FrostedComposerSlider, value: number) => {
    frostedSaver.current?.queue(key, value)
  }, [])

  const ensureValidProviderSelection = useCallback(
    async (nextSettings: MousseSettings, providers = options?.llmProviders ?? []) => {
      const current = nextSettings.provider
      // By instance first: two accounts of one provider are two listings.
      const selectedProvider = providers.find((p) => listingServes(p, current))
      // The default's level is its own field; one packed into the model (an older record) still matches.
      const modelExists = Boolean(selectedProvider && findListedModel(selectedProvider.models, current.model))

      if (selectedProvider && modelExists) return nextSettings

      const first = providers.find((provider) => Boolean(provider.instanceId && provider.models.length))
      const provider = first && selectionFromListing(first, first.models[0]!.id)
      if (!provider && !current.instanceId && !current.model) return nextSettings
      return { ...nextSettings, provider: provider ?? { instanceId: '', llmProvider: '', model: '' } }
    },
    [options?.llmProviders]
  )

  const handleRestart = () => {
    void window.mousse.app.restart()
  }

  const closeSettings = useCallback(async () => {
    if (!await confirmNavigation('navigate', 'integrations')) return
    setSettingsOpen(false)
  }, [setSettingsOpen])

  const settingsHeader = (
    <header className="settings-header overlay-titlebar overlay-page-drag-header">
      <button
        type="button"
        className="overlay-titlebar-back"
        onClick={() => void closeSettings()}
        aria-label="Back"
      >
        <ArrowLeft size={14} strokeWidth={2} />
      </button>
      <h1>Settings</h1>
      {/* Settings covers the app title bar, so it carries the window buttons. */}
      <div className="titlebar-controls overlay-titlebar-controls">
        <WindowCaptionButtons />
      </div>
    </header>
  )

  const [navQuery, setNavQuery] = useState('')
  /** A page's own filter, filled in by a search result for one of its rows (a shortcut); `seq` starts it afresh. */
  const [pageFilter, setPageFilter] = useState<{ text: string; seq: number }>({ text: '', seq: 0 })
  const searchRef = useRef<HTMLInputElement>(null)
  /** Opens a page, then brings `anchor` (a search result's setting) into view and focuses it. */
  const goToSection = (id: SettingsSectionId, anchor?: string, filter?: string) => {
    const arrive = () => {
      setActiveSection(id)
      setAnchorNote(null)
      // A result for a filtered row fills the page's filter; any other arrival opens the page unfiltered.
      setPageFilter((current) => (filter !== undefined ? { text: filter, seq: current.seq + 1 } : current.text ? { text: '', seq: current.seq + 1 } : current))
      if (anchor) setPendingAnchor({ anchor, seq: ++anchorSeq.current })
    }
    // Only the integrations editors hold unsaved drafts; ask before leaving that section.
    if (activeSection !== 'integrations' || id === 'integrations') {
      arrive()
      return
    }
    void confirmNavigation('navigate', 'integrations').then((allowed) => { if (allowed) arrive() })
  }
  const openResult = (result: SettingsSearchResult) => goToSection(result.section, result.anchor, result.filter)
  const reviewPending = useStorageReviewPending()
  const searching = navQuery.trim() !== ''
  const results = useMemo(() => searchSettings(navQuery, SEARCH_PAGES, searchIndex()), [navQuery])
  const sectionOf = (id: SettingsSectionId) => SETTINGS_SECTIONS.find((section) => section.id === id)!
  // Settings grants access (devices, agents, bots, phones): outside Appearance, where themes are edited, the theme's CSS
  // is off so it cannot relabel those controls; its colours stay. Prompts on these pages still pause the whole theme.
  const themeGuarded = settingsOpen && activeSection !== 'appearance' ? '' : undefined
  const activeSectionInfo = sectionOf(activeSection)
  const activeSectionLabel = activeSectionInfo.label
  /** Up and Down move through the results; Up from the first goes back to the search field. */
  const moveInResults = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('.settings-nav-result')]
    const at = items.indexOf(document.activeElement as HTMLElement)
    const next = at + (event.key === 'ArrowDown' ? 1 : -1)
    event.preventDefault()
    if (next < 0) searchRef.current?.focus()
    else items[Math.min(next, items.length - 1)]?.focus()
  }

  const settingsNav = (
    <nav className="settings-nav" aria-label="Settings sections">
      <SettingsSearch
        className="settings-nav-search"
        value={navQuery}
        ariaLabel="Search settings"
        inputRef={searchRef}
        onChange={setNavQuery}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && results[0]) {
            event.preventDefault()
            openResult(results[0])
          } else if (event.key === 'ArrowDown' && results[0]) {
            event.preventDefault()
            event.currentTarget.closest('.settings-nav')?.querySelector<HTMLElement>('.settings-nav-result')?.focus()
          }
        }}
      />
      {searching && results.length > 0 && (
        <div className="settings-nav-results" role="group" aria-label="Search results" onKeyDown={moveInResults}>
          {results.map((result) => {
            const section = sectionOf(result.section)
            const Icon = section.icon
            return (
              <button
                key={result.anchor ?? result.section}
                type="button"
                className="settings-nav-item settings-nav-result"
                aria-label={result.anchor ? `${result.title}, ${section.label}` : result.title}
                onClick={() => openResult(result)}
              >
                <span className="settings-nav-item-icon" data-hue={section.hue}>
                  <Icon size={14} strokeWidth={1.8} aria-hidden="true" />
                </span>
                {/* The whole title wraps: results such as the worktree removal rules differ only at the end. */}
                <span className="settings-nav-result-text">
                  <span className="settings-nav-result-title">{result.title}</span>
                  {result.anchor && <span className="settings-nav-result-page">{section.label}</span>}
                </span>
              </button>
            )
          })}
        </div>
      )}
      {!searching && VISIBLE_SETTINGS_SECTIONS.map((section, index, visible) => {
        const Icon = section.icon
        const active = activeSection === section.id
        const startsGroup = index === 0 || visible[index - 1].group !== section.group
        return (
          <Fragment key={section.id}>
            {startsGroup && <p className="settings-nav-group">{section.group}</p>}
            <button
              type="button"
              className={`settings-nav-item${active ? ' active' : ''}`}
              onClick={() => goToSection(section.id)}
              aria-current={active ? 'page' : undefined}
              aria-label={section.id === 'storage' && reviewPending ? 'Storage, new cleanup rules to review' : undefined}
            >
              <span className="settings-nav-item-icon" data-hue={section.hue}>
                <Icon size={14} strokeWidth={1.8} aria-hidden="true" />
              </span>
              {section.label}
              {section.id === 'storage' && reviewPending && <span className="settings-nav-dot" data-testid="storage-review-dot" aria-hidden="true" />}
            </button>
          </Fragment>
        )
      })}
      {searching && results.length === 0 && <p className="settings-nav-empty">No matching settings</p>}
      <DownloadsIndicator variant="nav" />
    </nav>
  )

  if (!settings || !options) {
    return (
      <div data-mousse="settings" data-mousse-guarded={themeGuarded} className="settings-page overlay-page" hidden={!settingsOpen} data-page-hue={activeSectionInfo.hue}>
        {settingsOpen && <ChatWallpaper on="page" />}
        {settingsHeader}
        <div className="settings-body">
          {settingsNav}
          <div className="settings-status">
            {loadError ? (
              <>
                <p className="settings-error">{loadError}</p>
                <button type="button" className="settings-retry-btn" onClick={loadSettings}>
                  Retry
                </button>
              </>
            ) : (
              <DelayedLoader label="Loading settings" />
            )}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div data-mousse="settings" data-mousse-guarded={themeGuarded} className="settings-page overlay-page" hidden={!settingsOpen} data-page-hue={activeSectionInfo.hue}>
      {settingsOpen && <ChatWallpaper on="page" />}
      {settingsOpen && <ChatWallpaper on="preview" />}
      {settingsHeader}

      <div className="settings-body">
        {settingsNav}

        <div className="settings-content" key={activeSection} ref={contentRef}>
          <SettingsPageTitle title={activeSectionLabel} />
          {anchorNote && (
            <p ref={noteRef} className="settings-page-note" role="status" tabIndex={-1}>
              {anchorNote.text}
            </p>
          )}
          {activeSection === 'storage' && <StorageSettings branches={settings.branches} onBranches={(branches) => updateSettings({ branches })} />}
          {activeSection === 'general' && (
            <GeneralSettings settings={settings} onUpdate={updateSettings} />
          )}
          {activeSection === 'appearance' && (
            <AppearanceSettings
              settings={settings}
              options={options}
              onUpdate={updateSettings}
              restartRequired={restartRequired}
              onRestart={handleRestart}
              onPreviewAcrylicIntensity={previewAcrylicIntensity}
              onCommitAcrylicIntensity={commitAcrylicIntensity}
              onPreviewAppGlassIntensity={previewAppGlassIntensity}
              onCommitAppGlassIntensity={commitAppGlassIntensity}
            />
          )}
          {activeSection === 'chat' && (
            <ChatSettings
              settings={settings}
              onUpdate={updateSettings}
              onPreviewFrostedComposer={previewFrostedComposer}
              onCommitFrostedComposer={commitFrostedComposer}
            />
          )}
          {activeSection === 'integrations' && (
            <SkillsMcpSettings
              client={integrationClient}
              profileId={profileId}
              projectId={integrationProject || undefined}
              projects={projects}
              onProjectChange={setIntegrationProject}
              settings={settings}
              options={options}
              onUpdate={updateSettings}
            />
          )}
          {activeSection === 'activity' && (
          <section id="activity" className="settings-section">
            <ActivitySection />
          </section>
          )}

          {activeSection === 'providers' && (
            <section id="providers" className="settings-section">
              <ProvidersSettings
                settings={settings}
                refreshProviderData={refreshProviderData}
                updateSettings={updateSettings}
                ensureValidProviderSelection={ensureValidProviderSelection}
              />
            </section>
          )}

          {activeSection === 'speech' && (
        <section id="speech" className="settings-section">
          <SpeechSettings />
        </section>
          )}

          {activeSection === 'pill' && <PillSettings settings={settings} onUpdate={updateSettings} />}

          {activeSection === 'shortcuts' && <ShortcutsSettings key={pageFilter.seq} initialQuery={pageFilter.text} settings={settings} onUpdate={updateSettings} />}

          {activeSection === 'labs' && <LabsSettings settings={settings} onUpdate={updateSettings} />}

          {activeSection === 'agents' && <AgentsSettings settings={settings} options={options} updateSettings={updateSettings} />}

          {activeSection === 'guardrails' && <GuardrailsSettings settings={settings} updateSettings={updateSettings} />}

          {activeSection === 'computer' && <ComputerUseSettings settings={settings} onUpdate={updateSettings} />}
          {activeSection === 'projects' && <ProjectsSettings />}
          {activeSection === 'source-control' && <SourceControlSettings />}

          {activeSection === 'connections' && (
          <section id="connections" className="settings-section">
            <DevicesSettings />
          </section>
          )}

          {activeSection === 'this-computer' && (
          <section id="this-computer" className="settings-section">
            <ThisComputerSection />
          </section>
          )}
        </div>
      </div>
    </div>
  )
}
