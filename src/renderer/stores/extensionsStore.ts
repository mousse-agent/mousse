import { create } from 'zustand'
import type {
  EffectiveAuthority,
  ExtensionAccountsView,
  ExtensionCatalogListing,
  ExtensionConnectionsView,
  ExtensionInstallRequest,
  ExtensionManifest,
  ExtensionMediaRequest,
  ExtensionMediaResponse,
  ExtensionMutationResponse,
  ExtensionPanelCommand,
  ExtensionPanelOwnerKind,
  ExtensionPanelSessionSnapshot,
  ExtensionPlatformTarget,
  ExtensionRegistryAddRequest,
  ExtensionRegistryConfig,
  ExtensionRollbackRequest,
  ExtensionSetConnectionRequest,
  ExtensionSetEnabledRequest,
  ExtensionSettingsUpdateRequest,
  ExtensionSettingsView,
  ExtensionSummary,
  ExtensionUninstallRequest,
  ExtensionUpdateRequest
} from '../../shared/extensions/types'
import { ipcErrorLine } from '../lib/errorText'

/**
 * Installed extensions, the marketplace catalog and open extension panel sessions, as the renderer shows them.
 * MMS owns every fact here; this store only caches what was last read and refetches on `extensions:changed`.
 *
 * Panel hosts (thread and bot side panels) read `openSessions` and pick the one on screen per owner through
 * `activePanelSessionByOwner`, keyed by `panelOwnerKey(kind, id)`.
 */

/** What `extensions.inspectLocal` reports about a sideloaded package before it is installed. */
export interface InspectedLocalPackage {
  kind: 'zip' | 'folder'
  manifest: ExtensionManifest
  effectiveAuthority: EffectiveAuthority
  ignoredContributions: string[]
  sha256: string
  target: ExtensionPlatformTarget
  /** Registries whose catalogs list this id: installing it takes the id over (`developerOverride`). */
  claimedByRegistries: string[]
  /** Validated logo data URL read from the local package when present. */
  iconDataUrl?: string
}

/** Cache key for `media`: `registry:<registryId>:<extensionId>` or `installed:<extensionId>`. */
export const extensionMediaKey = (extensionId: string, registryId?: string): string =>
  registryId ? `registry:${registryId}:${extensionId}` : `installed:${extensionId}`

/** One registry the catalog sync could not read. */
export interface ExtensionCatalogSyncError {
  registryId: string
  message: string
}

/** The failures in an `extensions.syncCatalog` answer (`failed`, or the `results` that are not ok). */
export function catalogSyncFailures(result: unknown): ExtensionCatalogSyncError[] {
  const value = (result ?? {}) as { failed?: unknown; results?: unknown }
  const rows = Array.isArray(value.failed)
    ? value.failed
    : Array.isArray(value.results)
      ? (value.results as Array<{ ok?: boolean; registryId?: unknown; error?: { message?: unknown } }>).filter((row) => row && row.ok === false).map((row) => ({ registryId: row.registryId, message: row.error?.message }))
      : []
  return rows.flatMap((row: { registryId?: unknown; message?: unknown }) =>
    row && typeof row.registryId === 'string'
      ? [{ registryId: row.registryId, message: typeof row.message === 'string' && row.message ? row.message : 'The registry could not be synced.' }]
      : [])
}

export interface ExtensionPanelOpenRequest {
  extensionId: string
  panelId: string
  ownerKind: ExtensionPanelOwnerKind
  ownerId: string
  payload?: unknown
}

/** The key of one `accounts` setting in `ExtensionsState.accounts`. */
export const accountsKey = (extensionId: string, key: string): string => `${extensionId}:${key}`

/** The key of one panel owner in `activePanelSessionByOwner`: `thread:<id>` or `bot:<id>`. */
export const panelOwnerKey = (kind: ExtensionPanelOwnerKind, id: string): string => `${kind}:${id}`

export interface ExtensionsState {
  installed: ExtensionSummary[]
  registries: ExtensionRegistryConfig[]
  catalogListings: ExtensionCatalogListing[]
  /** Registries whose catalog is past its expiry: browsing works, installing does not. */
  staleRegistryIds: string[]
  /** True once the first `refresh` finished, so the page can pick its first tab. */
  loaded: boolean
  loading: boolean
  catalogLoading: boolean
  /** A catalog sync is running (the Marketplace's first fetch, Refresh or Retry). */
  syncing: boolean
  /** Registries the last sync could not read, with why; cleared by the next sync. */
  syncErrors: ExtensionCatalogSyncError[]
  /**
   * Bumped when the window's daemon connection comes back: the leases of every guest ended with the old one, so each
   * displayed panel attaches again under a fresh lease.
   */
  connectionEpoch: number
  error: string | null
  selectedExtensionId: string | null
  connections: Record<string, ExtensionConnectionsView>
  settings: Record<string, ExtensionSettingsView>
  /** `accounts` settings by `accountsKey(extensionId, key)`: emails and status, never a token. */
  accounts: Record<string, ExtensionAccountsView>
  media: Record<string, ExtensionMediaResponse>
  openSessions: ExtensionPanelSessionSnapshot[]
  activePanelSessionByOwner: Record<string, string>

  refresh: () => Promise<void>
  syncCatalog: (registryId?: string) => Promise<void>
  loadCatalog: (query?: string) => Promise<void>
  install: (request: ExtensionInstallRequest) => Promise<ExtensionMutationResponse>
  update: (request: ExtensionUpdateRequest) => Promise<ExtensionMutationResponse>
  setEnabled: (request: ExtensionSetEnabledRequest) => Promise<ExtensionMutationResponse>
  rollback: (request: ExtensionRollbackRequest) => Promise<ExtensionMutationResponse>
  uninstall: (request: ExtensionUninstallRequest) => Promise<ExtensionMutationResponse>
  /** Adds a registry and syncs it at once; `syncError` says why its first sync failed (it stays added). */
  addRegistry: (request: ExtensionRegistryAddRequest) => Promise<{ syncError?: string }>
  removeRegistry: (registryId: string) => Promise<void>
  inspectLocal: (path: string) => Promise<InspectedLocalPackage>
  loadConnections: (extensionId: string) => Promise<ExtensionConnectionsView>
  setConnection: (request: ExtensionSetConnectionRequest) => Promise<ExtensionConnectionsView>
  loadSettings: (extensionId: string) => Promise<ExtensionSettingsView>
  loadMedia: (request: ExtensionMediaRequest) => Promise<ExtensionMediaResponse>
  updateSettings: (request: ExtensionSettingsUpdateRequest) => Promise<ExtensionSettingsView>
  setSecret: (extensionId: string, slot: string, value: string) => Promise<void>
  deleteSecret: (extensionId: string, slot: string) => Promise<void>
  /** Reads an `accounts` setting; `check` also asks Google whether each sign-in still works (cached a minute). */
  loadAccounts: (extensionId: string, key: string, options?: { check?: boolean }) => Promise<ExtensionAccountsView>
  /**
   * Sign in with Google: checks the key, opens Google's page in the browser (`open`), and waits for the person to
   * come back. A saved account's `email` signs it in again with its own key. Resolves with the account's email.
   */
  signInWithGoogle: (
    request: { extensionId: string; key: string; keyJson?: string; clientId?: string; clientSecret?: string; email?: string },
    open: (url: string) => void
  ) => Promise<string>
  cancelGoogleSignIn: (extensionId: string) => Promise<void>
  addAppPassword: (request: { extensionId: string; key: string; email: string; appPassword: string }) => Promise<void>
  setDefaultAccount: (extensionId: string, key: string, email: string) => Promise<void>
  removeAccount: (extensionId: string, key: string, email: string) => Promise<void>
  selectExtension: (extensionId: string | null) => void
  refreshPanelSessions: () => Promise<void>
  openPanel: (request: ExtensionPanelOpenRequest) => Promise<void>
  closePanel: (sessionKey: string) => Promise<void>
  handlePanelCommand: (command: ExtensionPanelCommand) => void
  setActivePanelSession: (ownerKey: string, sessionKey: string | null) => void
  /** The daemon connection came back: reread the open panels, then let displayed panels attach under fresh leases. */
  reattachPanels: () => Promise<void>
}

const api = () => window.mousse.extensions

/** A failure as one plain line for the page. */
export const extensionErrorText = (error: unknown): string => ipcErrorLine(error) || 'Something went wrong. Try again.'

/** Latest-call-wins guards: a slow earlier read never overwrites a newer one. */
let listSeq = 0
let catalogSeq = 0
let sessionsSeq = 0
let syncSeq = 0
let lastCatalogQuery: string | undefined
const mediaInFlight = new Map<string, Promise<ExtensionMediaResponse>>()

function withoutOwnersOf(active: Record<string, string>, sessionKeys: ReadonlySet<string>): Record<string, string> {
  let changed = false
  const next: Record<string, string> = {}
  for (const [owner, key] of Object.entries(active)) {
    if (sessionKeys.has(key)) changed = true
    else next[owner] = key
  }
  return changed ? next : active
}

export const useExtensionsStore = create<ExtensionsState>((set, get) => {
  /** Runs a mutation, then refetches the list; a failure lands in `error` and is rethrown for the caller's dialog. */
  const mutate = async <T>(task: () => Promise<T>): Promise<T> => {
    set({ error: null })
    try {
      const result = await task()
      await get().refresh()
      return result
    } catch (error) {
      set({ error: extensionErrorText(error) })
      throw error
    }
  }

  return {
    installed: [],
    registries: [],
    catalogListings: [],
    staleRegistryIds: [],
    loaded: false,
    loading: false,
    catalogLoading: false,
    syncing: false,
    syncErrors: [],
    connectionEpoch: 0,
    error: null,
    selectedExtensionId: null,
    connections: {},
    settings: {},
    accounts: {},
    media: {},
    openSessions: [],
    activePanelSessionByOwner: {},

    refresh: async () => {
      const seq = ++listSeq
      set({ loading: true })
      try {
        const result = await api().list()
        if (seq !== listSeq) return
        set({ installed: result.extensions, registries: result.registries, loaded: true, loading: false })
      } catch (error) {
        if (seq !== listSeq) return
        set({ loading: false, loaded: true, error: extensionErrorText(error) })
      }
    },

    syncCatalog: async (registryId) => {
      const seq = ++syncSeq
      set({ syncing: true })
      let failures: ExtensionCatalogSyncError[]
      try {
        failures = catalogSyncFailures(await api().syncCatalog(registryId ? { registryId } : undefined))
      } catch (error) {
        failures = [{ registryId: registryId ?? '', message: extensionErrorText(error) }]
      }
      if (seq === syncSeq) {
        // A one-registry sync only answers for that registry; the others keep what the last full sync said.
        const kept = registryId ? get().syncErrors.filter((row) => row.registryId !== registryId && row.registryId !== '') : []
        mediaInFlight.clear()
        set({ syncing: false, syncErrors: [...kept, ...failures], media: {} })
      }
      await get().loadCatalog(lastCatalogQuery)
    },

    loadCatalog: async (query) => {
      lastCatalogQuery = query
      const seq = ++catalogSeq
      set({ catalogLoading: true })
      try {
        const result = await api().catalog(query ? { query } : undefined)
        if (seq !== catalogSeq) return
        set({ catalogListings: result.listings, staleRegistryIds: result.staleRegistryIds, catalogLoading: false })
      } catch (error) {
        if (seq !== catalogSeq) return
        set({ catalogLoading: false, error: extensionErrorText(error) })
      }
    },

    install: (request) => mutate(() => api().install(request)),
    update: (request) => mutate(() => api().update(request)),
    setEnabled: (request) => mutate(() => api().setEnabled(request)),
    rollback: (request) => mutate(() => api().rollback(request)),
    uninstall: async (request) => {
      const result = await mutate(() => api().uninstall(request))
      set((state) => {
        const connections = { ...state.connections }
        const settings = { ...state.settings }
        delete connections[request.extensionId]
        delete settings[request.extensionId]
        return {
          connections,
          settings,
          selectedExtensionId: state.selectedExtensionId === request.extensionId ? null : state.selectedExtensionId
        }
      })
      return result
    },
    addRegistry: async (request) => {
      const result = (await mutate(() => api().addRegistry(request))) as { registry?: { id?: unknown }; syncError?: unknown } | undefined
      const syncError = typeof result?.syncError === 'string' && result.syncError ? result.syncError : undefined
      const registryId = typeof result?.registry?.id === 'string' ? result.registry.id : undefined
      if (registryId) {
        set((state) => ({
          syncErrors: [...state.syncErrors.filter((row) => row.registryId !== registryId), ...(syncError ? [{ registryId, message: syncError }] : [])]
        }))
      }
      await get().loadCatalog(lastCatalogQuery)
      return syncError ? { syncError } : {}
    },
    removeRegistry: async (registryId) => {
      await mutate(() => api().removeRegistry({ registryId }))
      await get().loadCatalog(lastCatalogQuery)
    },
    inspectLocal: async (path) => (await api().inspectLocal({ path })) as InspectedLocalPackage,

    loadConnections: async (extensionId) => {
      const view = await api().connections({ extensionId })
      set((state) => ({ connections: { ...state.connections, [extensionId]: view } }))
      return view
    },
    setConnection: async (request) => {
      const view = await api().setConnection(request)
      set((state) => ({ connections: { ...state.connections, [request.extensionId]: view } }))
      return view
    },
    loadSettings: async (extensionId) => {
      const view = await api().settings({ extensionId })
      set((state) => ({ settings: { ...state.settings, [extensionId]: view } }))
      return view
    },
    loadMedia: (request) => {
      const key = extensionMediaKey(request.extensionId, request.registryId)
      const cached = get().media[key]
      if (cached) return Promise.resolve(cached)
      const pending = mediaInFlight.get(key)
      if (pending) return pending
      const mediaApi = api().media
      if (typeof mediaApi !== 'function') {
        const empty: ExtensionMediaResponse = { screenshots: [] }
        return Promise.resolve(empty)
      }
      const run = mediaApi(request)
        .then((result) => {
          set((state) => ({ media: { ...state.media, [key]: result } }))
          return result
        })
        .catch(() => ({ screenshots: [] as ExtensionMediaResponse['screenshots'] }))
        .finally(() => {
          if (mediaInFlight.get(key) === run) mediaInFlight.delete(key)
        })
      mediaInFlight.set(key, run)
      return run
    },
    updateSettings: async (request) => {
      const view = await api().updateSettings(request)
      set((state) => ({ settings: { ...state.settings, [request.extensionId]: view } }))
      return view
    },
    setSecret: async (extensionId, slot, value) => {
      await api().setSecret({ extensionId, slot, value })
      await get().loadSettings(extensionId)
    },
    deleteSecret: async (extensionId, slot) => {
      await api().deleteSecret({ extensionId, slot })
      await get().loadSettings(extensionId)
    },
    loadAccounts: async (extensionId, key, options) => {
      const request = { extensionId, key }
      const view = options?.check ? await api().accounts.checkStatus(request) : await api().accounts.list(request)
      set((state) => ({ accounts: { ...state.accounts, [accountsKey(extensionId, key)]: view } }))
      return view
    },
    signInWithGoogle: async (request, open) => {
      const { attemptId, authUrl } = await api().accounts.startGoogleSignIn(request)
      open(authUrl)
      const { email, view } = await api().accounts.finishGoogleSignIn({ extensionId: request.extensionId, key: request.key, attemptId })
      set((state) => ({ accounts: { ...state.accounts, [accountsKey(request.extensionId, request.key)]: view } }))
      return email
    },
    cancelGoogleSignIn: async (extensionId) => {
      await api().accounts.cancelGoogleSignIn({ extensionId })
    },
    addAppPassword: async (request) => {
      const view = await api().accounts.addAppPassword(request)
      set((state) => ({ accounts: { ...state.accounts, [accountsKey(request.extensionId, request.key)]: view } }))
    },
    setDefaultAccount: async (extensionId, key, email) => {
      const view = await api().accounts.setDefault({ extensionId, key, email })
      set((state) => ({ accounts: { ...state.accounts, [accountsKey(extensionId, key)]: view } }))
    },
    removeAccount: async (extensionId, key, email) => {
      const view = await api().accounts.remove({ extensionId, key, email })
      set((state) => ({ accounts: { ...state.accounts, [accountsKey(extensionId, key)]: view } }))
    },
    selectExtension: (selectedExtensionId) => set({ selectedExtensionId }),

    refreshPanelSessions: async () => {
      const seq = ++sessionsSeq
      try {
        const sessions: ExtensionPanelSessionSnapshot[] = await api().panel.listSessions({})
        if (seq !== sessionsSeq) return
        const open = sessions.filter((session) => session.open)
        const live = new Set(open.map((session) => session.sessionKey))
        set((state) => {
          const gone = new Set(Object.values(state.activePanelSessionByOwner).filter((key) => !live.has(key)))
          return { openSessions: open, activePanelSessionByOwner: withoutOwnersOf(state.activePanelSessionByOwner, gone) }
        })
      } catch {
        // Panels keep what they show; the next command or change refetches.
      }
    },

    openPanel: async (request) => {
      const result = await api().panel.open(request) as { sessionKey?: string } | undefined
      if (result?.sessionKey) get().setActivePanelSession(panelOwnerKey(request.ownerKind, request.ownerId), result.sessionKey)
      await get().refreshPanelSessions()
    },

    closePanel: async (sessionKey) => {
      const session = get().openSessions.find((candidate) => candidate.sessionKey === sessionKey)
      if (!session) return
      await api().panel.close({ extensionId: session.key.extensionId, panelId: session.key.panelId, sessionKey })
      set((state) => ({
        openSessions: state.openSessions.filter((candidate) => candidate.sessionKey !== sessionKey),
        activePanelSessionByOwner: withoutOwnersOf(state.activePanelSessionByOwner, new Set([sessionKey]))
      }))
    },

    handlePanelCommand: (command) => {
      if (command.kind === 'open') {
        if (command.focus) get().setActivePanelSession(panelOwnerKey(command.ownerKind, command.ownerId), command.sessionKey)
      } else if (command.kind === 'close') {
        set((state) => ({
          openSessions: state.openSessions.filter((session) => session.sessionKey !== command.sessionKey),
          activePanelSessionByOwner: withoutOwnersOf(state.activePanelSessionByOwner, new Set([command.sessionKey]))
        }))
      } else {
        set((state) => {
          const gone = new Set(state.openSessions.filter((session) => session.key.extensionId === command.extensionId).map((session) => session.sessionKey))
          return {
            openSessions: state.openSessions.filter((session) => !gone.has(session.sessionKey)),
            activePanelSessionByOwner: withoutOwnersOf(state.activePanelSessionByOwner, gone)
          }
        })
      }
      void get().refreshPanelSessions()
    },

    reattachPanels: async () => {
      await get().refreshPanelSessions()
      set((state) => ({ connectionEpoch: state.connectionEpoch + 1 }))
    },

    setActivePanelSession: (ownerKey, sessionKey) => set((state) => {
      if (state.activePanelSessionByOwner[ownerKey] === (sessionKey ?? undefined)) return state
      const next = { ...state.activePanelSessionByOwner }
      if (sessionKey) next[ownerKey] = sessionKey
      else delete next[ownerKey]
      return { activePanelSessionByOwner: next }
    })
  }
})

/**
 * Keeps the store in step with MMS: reads the list and open panels once, then refetches on `extensions:changed` and
 * follows panel commands. Returns the cleanup.
 */
export function connectExtensionsStore(): () => void {
  const extensions = window.mousse?.extensions
  if (!extensions) return () => undefined
  const store = useExtensionsStore.getState()
  void store.refresh()
  void store.refreshPanelSessions()
  const offChanged = extensions.onChanged((event) => {
    const state = useExtensionsStore.getState()
    void state.refresh()
    if (event.reason === 'catalog' || event.reason === 'registries') void state.loadCatalog(lastCatalogQuery)
    if (event.reason === 'reconnected') void state.reattachPanels()
    if (event.reason === 'connections') {
      for (const id of event.extensionIds) if (state.connections[id]) void state.loadConnections(id).catch(() => undefined)
    }
    if (event.reason === 'settings') {
      for (const id of event.extensionIds) if (state.settings[id]) void state.loadSettings(id).catch(() => undefined)
      for (const view of Object.values(state.accounts)) {
        if (event.extensionIds.includes(view.extensionId)) void state.loadAccounts(view.extensionId, view.key).catch(() => undefined)
      }
    }
  })
  const offCommand = extensions.onPanelCommand((command) => useExtensionsStore.getState().handlePanelCommand(command))
  return () => {
    offChanged()
    offCommand()
    // The next profile's extensions are read fresh; nothing of this one stays on screen.
    listSeq += 1
    catalogSeq += 1
    sessionsSeq += 1
    syncSeq += 1
    lastCatalogQuery = undefined
    mediaInFlight.clear()
    useExtensionsStore.setState({
      installed: [], registries: [], catalogListings: [], staleRegistryIds: [], loaded: false, loading: false, catalogLoading: false,
      syncing: false, syncErrors: [],
      error: null, selectedExtensionId: null, connections: {}, settings: {}, accounts: {}, media: {}, openSessions: [], activePanelSessionByOwner: {}
    })
  }
}
