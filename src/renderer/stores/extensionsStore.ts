import { create, type StoreApi, type UseBoundStore } from 'zustand'
import type {
  EffectiveAuthority,
  ExtensionAccountsView,
  ExtensionAppPasswordRequest,
  ExtensionCatalogListing,
  ExtensionCatalogListResponse,
  ExtensionConnectionsView,
  ExtensionGoogleSignInStartRequest,
  ExtensionInstallRequest,
  ExtensionKeyPoolView,
  ExtensionManifest,
  ExtensionMediaRequest,
  ExtensionMediaResponse,
  ExtensionMutationResponse,
  ExtensionPanelCommand,
  ExtensionPanelOpenRequest,
  ExtensionPanelOwnerKind,
  ExtensionPanelSessionSnapshot,
  ExtensionPlatformTarget,
  ExtensionRegistryAddRequest,
  ExtensionRegistryConfig,
  ExtensionRevisions,
  ExtensionRollbackRequest,
  ExtensionSetConnectionRequest,
  ExtensionSetEnabledRequest,
  ExtensionSettingsUpdateRequest,
  ExtensionSettingsView,
  ExtensionsChangedEventData,
  ExtensionSummary,
  ExtensionUninstallRequest,
  ExtensionUpdateRequest,
  SearchProviderSelection,
  SearchSettingsView
} from '../../shared/extensions/types'
import { ipcErrorLine } from '../lib/errorText'

/**
 * Installed extensions, the marketplace catalog and open extension panel sessions, as the renderer shows them.
 * MMS owns every fact here; this store only caches what was last read and refetches on `extensions:changed`.
 *
 * `useExtensionsStore` is this computer's. The Extensions page shows another computer from that computer's own store
 * (`extensionsOf`), made of the same calls sent there, so an answer never lands on the wrong computer.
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

/** The key of one `accounts` or `secretPool` setting in `ExtensionsState`. */
export const accountsKey = (extensionId: string, key: string): string => `${extensionId}:${key}`
export const keyPoolKey = (extensionId: string, key: string): string => `${extensionId}:${key}`

/** The key of one panel owner in `activePanelSessionByOwner`: `thread:<id>` or `bot:<id>`. */
export const panelOwnerKey = (kind: ExtensionPanelOwnerKind, id: string): string => `${kind}:${id}`

/** What the Extensions page shows and does, for one computer. */
export interface ExtensionsManagement {
  installed: ExtensionSummary[]
  registries: ExtensionRegistryConfig[]
  catalogListings: ExtensionCatalogListing[]
  /** Registries whose catalog is past its expiry: browsing works, installing does not. */
  staleRegistryIds: string[]
  /** True once the first `refresh` finished, so the page can pick its first tab. */
  loaded: boolean
  /** Why the last `refresh` failed. */
  readError: string | null
  loading: boolean
  catalogLoading: boolean
  /** True once a catalog was read. */
  catalogLoaded: boolean
  /** Why the last catalog read failed. */
  catalogError: string | null
  /** A catalog sync is running. */
  syncing: boolean
  /** Registries the last sync could not read, with why; the next sync replaces them. */
  syncErrors: ExtensionCatalogSyncError[]
  error: string | null
  connections: Record<string, ExtensionConnectionsView>
  settings: Record<string, ExtensionSettingsView>
  /** `accounts` settings by `accountsKey(extensionId, key)`: emails and status, never a token. */
  accounts: Record<string, ExtensionAccountsView>
  /** `secretPool` settings by `keyPoolKey(extensionId, key)`: metadata and health only, never raw secrets. */
  keyPools: Record<string, ExtensionKeyPoolView>
  /** Search provider selection, route status, and consented legacy key migration offers. */
  searchSettings: SearchSettingsView | null
  media: Record<string, ExtensionMediaResponse>

  refresh: () => Promise<void>
  /** Fetches the catalogs now. `due`: only those not checked for a while, as opening the page does. */
  syncCatalog: (options?: { due?: boolean }) => Promise<void>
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
  /** Reads an `accounts` setting; `check` also asks whether each account still works (cached a minute). */
  loadAccounts: (extensionId: string, key: string, options?: { check?: boolean }) => Promise<ExtensionAccountsView>
  /**
   * Sign in with Google: checks the key, opens Google's page in the browser (`open`), and waits for the person to
   * come back. A saved account's `email` signs it in again with its own key.
   */
  signInWithGoogle: (request: ExtensionGoogleSignInStartRequest, open: (url: string) => void) => Promise<void>
  /** Has the extension try an email and app password; the account is saved only when it works. */
  connectAppPassword: (request: ExtensionAppPasswordRequest) => Promise<void>
  /** Ends a sign-in or check this window began; nothing of it is saved. */
  cancelConnect: (extensionId: string, attemptId: string) => Promise<void>
  setDefaultAccount: (extensionId: string, key: string, email: string) => Promise<void>
  removeAccount: (extensionId: string, key: string, email: string) => Promise<void>
  loadKeyPool: (extensionId: string, key: string) => Promise<ExtensionKeyPoolView>
  addPoolKey: (extensionId: string, key: string, input: { label: string; secret: string }) => Promise<ExtensionKeyPoolView>
  replacePoolKey: (extensionId: string, key: string, keyId: string, input: { secret: string; label?: string }) => Promise<ExtensionKeyPoolView>
  updatePoolKey: (extensionId: string, key: string, keyId: string, patch: { label?: string; disabled?: boolean }) => Promise<ExtensionKeyPoolView>
  reorderPoolKeys: (extensionId: string, key: string, orderedIds: string[]) => Promise<ExtensionKeyPoolView>
  removePoolKey: (extensionId: string, key: string, keyId: string) => Promise<ExtensionKeyPoolView>
  checkPoolKeyAgain: (extensionId: string, key: string, keyId: string) => Promise<ExtensionKeyPoolView>
  loadSearchSettings: () => Promise<SearchSettingsView>
  selectSearchProvider: (selection: SearchProviderSelection) => Promise<SearchSettingsView>
  migrateLegacySearchKey: (request: { service: 'exa' | 'parallel'; extensionId: string; label?: string }) => Promise<SearchSettingsView>
}

/** This computer's extensions, the one the page has open, and the side panels of this window. */
export interface ExtensionsState extends ExtensionsManagement {
  /**
   * Bumped when the window's daemon connection comes back: the leases of every guest ended with the old one, so each
   * displayed panel attaches again under a fresh lease.
   */
  connectionEpoch: number
  /** The extension the page shows, on whichever computer it is looked at. */
  selectedExtensionId: string | null
  /** One-shot request from Settings (e.g. Browse search extensions) to open Marketplace on a category or an extension's Settings tab. */
  pendingPlace: { tab?: 'installed' | 'marketplace'; category?: string | null; extensionId?: string | null; pageTab?: 'overview' | 'settings' } | null
  openSessions: ExtensionPanelSessionSnapshot[]
  activePanelSessionByOwner: Record<string, string>
  selectExtension: (extensionId: string | null) => void
  openMarketplace: (category?: string | null) => void
  openExtensionSettings: (extensionId: string) => void
  consumePendingPlace: () => void
  refreshPanelSessions: () => Promise<void>
  openPanel: (request: ExtensionPanelOpenRequest) => Promise<void>
  closePanel: (sessionKey: string) => Promise<void>
  handlePanelCommand: (command: ExtensionPanelCommand) => void
  setActivePanelSession: (ownerKey: string, sessionKey: string | null) => void
  /** The daemon connection came back: reread the open panels, then let displayed panels attach under fresh leases. */
  reattachPanels: () => Promise<void>
}

const api = () => window.mousse.extensions

type ExtensionsApi = Window['mousse']['extensions']
/** The calls of the page, for this computer or another one. */
type ManagementApi = Pick<ExtensionsApi, 'list' | 'catalog' | 'media' | 'syncCatalog' | 'inspectLocal' | 'install' | 'update' | 'setEnabled' | 'rollback' | 'uninstall'
  | 'addRegistry' | 'removeRegistry' | 'connections' | 'setConnection' | 'settings' | 'updateSettings' | 'setSecret' | 'deleteSecret' | 'accounts' | 'keyPool' | 'search'>

/** The same calls, sent to `node`. A key goes there in its call and is kept nowhere here. */
function remoteApi(node: string): ManagementApi & { changes(): Promise<ExtensionRevisions> } {
  const call = <T>(method: string) => (request: object = {}): Promise<T> => api().remote<T>(node, `extensions.${method}`, request)
  return {
    changes: call('changes'),
    list: call('list'),
    catalog: call('catalog'),
    // A listing's pictures are the same wherever its source is known: read here, they don't travel.
    media: async (request) => {
      const here = request.registryId ? await api().media(request).catch(() => undefined) : undefined
      return here?.screenshots.length ? here : call<ExtensionMediaResponse>('media')(request)
    },
    syncCatalog: call('syncCatalog'),
    inspectLocal: () => Promise.reject(new Error('A package file is installed on the computer it is on.')),
    // A listing is all another computer installs from here, so it is asked for no source.
    install: ({ source: _source, ...listing }) => call<ExtensionMutationResponse>('install')(listing),
    update: call('update'),
    setEnabled: call('setEnabled'),
    rollback: call('rollback'),
    uninstall: call('uninstall'),
    addRegistry: call('addRegistry'),
    removeRegistry: call('removeRegistry'),
    connections: call('connections'),
    setConnection: call('setConnection'),
    settings: call('settings'),
    updateSettings: call('updateSettings'),
    setSecret: call('setSecret'),
    deleteSecret: call('deleteSecret'),
    accounts: {
      list: call('accounts.list'),
      checkStatus: call('accounts.checkStatus'),
      startGoogleSignIn: call('accounts.startGoogleSignIn'),
      finishGoogleSignIn: call('accounts.finishGoogleSignIn'),
      connectAppPassword: call('accounts.connectAppPassword'),
      cancelConnect: call('accounts.cancelConnect'),
      setDefault: call('accounts.setDefault'),
      remove: call('accounts.remove')
    },
    keyPool: {
      list: call('keyPool.list'),
      add: call('keyPool.add'),
      replace: call('keyPool.replace'),
      update: call('keyPool.update'),
      reorder: call('keyPool.reorder'),
      remove: call('keyPool.remove'),
      checkAgain: call('keyPool.checkAgain')
    },
    search: {
      status: call('search.status'),
      select: call('search.select'),
      migrateLegacyKey: call('search.migrateLegacyKey')
    }
  }
}

/** A failure as one plain line for the page. */
export const extensionErrorText = (error: unknown): string => ipcErrorLine(error) || 'Something went wrong. Try again.'

/** Latest-call-wins guard of the open panels: a slow earlier read never overwrites a newer one. */
let sessionsSeq = 0
/** Moves on when the window goes to another profile. */
let profileSeq = 0
/** Differs once the window went to another profile. */
export const extensionsProfile = (): number => profileSeq

function withoutOwnersOf(active: Record<string, string>, sessionKeys: ReadonlySet<string>): Record<string, string> {
  let changed = false
  const next: Record<string, string> = {}
  for (const [owner, key] of Object.entries(active)) {
    if (sessionKeys.has(key)) changed = true
    else next[owner] = key
  }
  return changed ? next : active
}

const NOTHING_READ = {
  installed: [], registries: [], catalogListings: [], staleRegistryIds: [], loaded: false, readError: null, loading: false, catalogLoading: false, catalogLoaded: false,
  catalogError: null, syncing: false, syncErrors: [], error: null, connections: {}, settings: {}, accounts: {}, keyPools: {}, searchSettings: null, media: {}
}

type SetManagement = (next: Partial<ExtensionsManagement> | ((state: ExtensionsManagement) => Partial<ExtensionsManagement>)) => void

/** One computer's part of a store (`api` sends its calls there), and what follows its changes. */
function manage(api: () => ManagementApi) {
  // Latest-call-wins guards: a slow earlier read never overwrites a newer one.
  let listSeq = 0
  let catalogSeq = 0
  let syncSeq = 0
  let searchSeq = 0
  const keyPoolSeqs = new Map<string, number>()
  let lastCatalogQuery: string | undefined
  const mediaInFlight = new Map<string, Promise<ExtensionMediaResponse>>()

  const state = (set: SetManagement, get: () => ExtensionsManagement): ExtensionsManagement => {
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

    /** Shows an answer about accounts, unless the window went to another profile while it was on its way. */
    const showAccounts = async (answer: Promise<ExtensionAccountsView>): Promise<ExtensionAccountsView> => {
      const profile = profileSeq
      const view = await answer
      if (profile === profileSeq) set((state) => ({ accounts: { ...state.accounts, [accountsKey(view.extensionId, view.key)]: view } }))
      return view
    }

    /** Shows an answer about a key pool, unless the profile changed or a newer call superseded it. */
    const showKeyPool = async (
      extensionId: string,
      key: string,
      answer: Promise<ExtensionKeyPoolView>
    ): Promise<ExtensionKeyPoolView> => {
      const profile = profileSeq
      const mapKey = keyPoolKey(extensionId, key)
      const seq = (keyPoolSeqs.get(mapKey) ?? 0) + 1
      keyPoolSeqs.set(mapKey, seq)
      const view = await answer
      if (profile === profileSeq && keyPoolSeqs.get(mapKey) === seq) {
        set((state) => ({ keyPools: { ...state.keyPools, [keyPoolKey(view.extensionId, view.key)]: view } }))
      }
      return view
    }

    /** Shows an answer about search settings, unless the profile changed or a newer call superseded it. */
    const showSearchSettings = async (answer: Promise<SearchSettingsView>): Promise<SearchSettingsView> => {
      const profile = profileSeq
      const seq = ++searchSeq
      const view = await answer
      if (profile === profileSeq && seq === searchSeq) set({ searchSettings: view })
      return view
    }

    return {
      ...NOTHING_READ,

      refresh: async () => {
        const seq = ++listSeq
        set({ loading: true })
        try {
          const result = await api().list()
          if (seq !== listSeq) return
          set({ installed: result.extensions, registries: result.registries, loaded: true, readError: null, loading: false })
        } catch (error) {
          if (seq !== listSeq) return
          set({ loading: false, loaded: true, readError: extensionErrorText(error) })
        }
      },

      syncCatalog: async (options) => {
        const seq = ++syncSeq
        set({ syncing: true })
        let result: unknown
        let failures: ExtensionCatalogSyncError[]
        try {
          result = await api().syncCatalog(options)
          failures = catalogSyncFailures(result)
        } catch (error) {
          failures = [{ registryId: '', message: extensionErrorText(error) }]
        }
        if (seq !== syncSeq) return
        set({ syncing: false, syncErrors: failures })
        const synced = (result as { synced?: unknown[] } | undefined)?.synced
        if (options?.due && !synced?.length && failures.length === 0) return
        await get().loadCatalog(lastCatalogQuery)
      },

      loadCatalog: async (query) => {
        lastCatalogQuery = query
        const seq = ++catalogSeq
        set({ catalogLoading: true })
        try {
          const listings: ExtensionCatalogListing[] = []
          let page: ExtensionCatalogListResponse | undefined
          do {
            page = await api().catalog({ ...(query ? { query } : {}), ...(page?.nextCursor ? { cursor: page.nextCursor } : {}) })
            if (seq !== catalogSeq) return
            listings.push(...page.listings)
          } while (page.nextCursor)
          set({ catalogListings: listings, staleRegistryIds: page.staleRegistryIds, catalogLoading: false, catalogLoaded: true, catalogError: null })
        } catch (error) {
          if (seq !== catalogSeq) return
          set({ catalogLoading: false, catalogError: extensionErrorText(error) })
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
            accounts: Object.fromEntries(Object.entries(state.accounts).filter(([, view]) => view.extensionId !== request.extensionId))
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
        const run: Promise<ExtensionMediaResponse> = mediaApi(request)
          .then((result) => {
            // A catalog came while this was read: its pictures may be the old ones.
            if (mediaInFlight.get(key) !== run) return get().loadMedia(request)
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
        return showAccounts(options?.check ? api().accounts.checkStatus(request) : api().accounts.list(request))
      },
      signInWithGoogle: async (request, open) => {
        const { extensionId, key, attemptId } = request
        const { authUrl } = await api().accounts.startGoogleSignIn(request)
        open(authUrl)
        await showAccounts(api().accounts.finishGoogleSignIn({ extensionId, key, attemptId }).then((result) => result.view))
      },
      connectAppPassword: async (request) => { await showAccounts(api().accounts.connectAppPassword(request)) },
      cancelConnect: async (extensionId, attemptId) => { await api().accounts.cancelConnect({ extensionId, attemptId }) },
      setDefaultAccount: async (extensionId, key, email) => { await showAccounts(api().accounts.setDefault({ extensionId, key, email })) },
      removeAccount: async (extensionId, key, email) => { await showAccounts(api().accounts.remove({ extensionId, key, email })) },
      loadKeyPool: async (extensionId, key) => showKeyPool(extensionId, key, api().keyPool.list({ extensionId, key })),
      addPoolKey: async (extensionId, key, input) => {
        const profile = profileSeq
        const view = await showKeyPool(extensionId, key, api().keyPool.add({ extensionId, key, ...input }))
        if (profile === profileSeq) await get().refresh()
        return view
      },
      replacePoolKey: async (extensionId, key, keyId, input) => {
        const profile = profileSeq
        const view = await showKeyPool(extensionId, key, api().keyPool.replace({ extensionId, key, keyId, ...input }))
        if (profile === profileSeq) await get().refresh()
        return view
      },
      updatePoolKey: async (extensionId, key, keyId, patch) =>
        showKeyPool(extensionId, key, api().keyPool.update({ extensionId, key, keyId, ...patch })),
      reorderPoolKeys: async (extensionId, key, orderedIds) =>
        showKeyPool(extensionId, key, api().keyPool.reorder({ extensionId, key, orderedIds })),
      removePoolKey: async (extensionId, key, keyId) => {
        const profile = profileSeq
        const view = await showKeyPool(extensionId, key, api().keyPool.remove({ extensionId, key, keyId }))
        if (profile === profileSeq) await get().refresh()
        return view
      },
      checkPoolKeyAgain: async (extensionId, key, keyId) =>
        showKeyPool(extensionId, key, api().keyPool.checkAgain({ extensionId, key, keyId })),
      loadSearchSettings: async () => showSearchSettings(api().search.status()),
      selectSearchProvider: async (selection) => showSearchSettings(api().search.select(selection)),
      migrateLegacySearchKey: async (request) => {
        const profile = profileSeq
        const view = await showSearchSettings(api().search.migrateLegacyKey(request))
        if (profile === profileSeq) await get().refresh()
        return view
      }
    }
  }

  /** The other end says something changed: reads again what is held. */
  const changed = (get: () => ExtensionsManagement, set: SetManagement, event: ExtensionsChangedEventData): void => {
    const state = get()
    void state.refresh()
    if (event.reason === 'catalog' || event.reason === 'registries') {
      // Its pictures may be others now. Those on screen stay until they are read again.
      mediaInFlight.clear()
      set({ media: {} })
      void state.loadCatalog(lastCatalogQuery)
    }
    // An account taken away leaves the choices it was in.
    if (event.reason === 'connections' || event.reason === 'settings') {
      for (const id of event.extensionIds) if (state.connections[id]) void state.loadConnections(id).catch(() => undefined)
    }
    if (event.reason === 'settings') {
      for (const id of event.extensionIds) if (state.settings[id]) void state.loadSettings(id).catch(() => undefined)
      for (const view of Object.values(state.accounts)) {
        if (event.extensionIds.includes(view.extensionId)) void state.loadAccounts(view.extensionId, view.key).catch(() => undefined)
      }
      for (const view of Object.values(state.keyPools)) {
        if (event.extensionIds.includes(view.extensionId)) void state.loadKeyPool(view.extensionId, view.key).catch(() => undefined)
      }
    }
    if (state.searchSettings !== null) {
      void state.loadSearchSettings().catch(() => undefined)
    }
  }

  /** The next profile's extensions are read fresh; an answer on its way changes nothing any more. */
  const forget = (): void => {
    listSeq += 1
    catalogSeq += 1
    syncSeq += 1
    searchSeq += 1
    keyPoolSeqs.clear()
    lastCatalogQuery = undefined
    mediaInFlight.clear()
  }

  return { state, changed, forget }
}

const own = manage(api)

export const useExtensionsStore = create<ExtensionsState>((set, get) => {
  const management = own.state(set, get)
  return {
    ...management,
    connectionEpoch: 0,
    selectedExtensionId: null,
    pendingPlace: null,
    openSessions: [],
    activePanelSessionByOwner: {},

    uninstall: async (request) => {
      const result = await management.uninstall(request)
      if (get().selectedExtensionId === request.extensionId) set({ selectedExtensionId: null })
      return result
    },
    selectExtension: (selectedExtensionId) => set({ selectedExtensionId }),
    openMarketplace: (category = null) => set({ selectedExtensionId: null, pendingPlace: { tab: 'marketplace', category } }),
    openExtensionSettings: (extensionId) => set({ selectedExtensionId: extensionId, pendingPlace: { extensionId, pageTab: 'settings' } }),
    consumePendingPlace: () => set({ pendingPlace: null }),

    refreshPanelSessions: async () => {
      const seq = ++sessionsSeq
      try {
        const { sessions } = await api().panel.listSessions({})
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
      const { sessionKey } = await api().panel.open(request)
      if (request.focus !== false) get().setActivePanelSession(panelOwnerKey(request.ownerKind, request.ownerId), sessionKey)
      await get().refreshPanelSessions()
    },

    closePanel: async (sessionKey) => {
      await api().panel.close({ sessionKey })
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

/** What the page reads of one computer's store. */
export type ExtensionsManagementStore = Pick<UseBoundStore<StoreApi<ExtensionsManagement>>, 'getState' | 'subscribe' | 'getInitialState'>

interface OtherComputer {
  store: UseBoundStore<StoreApi<ExtensionsManagement>>
  changed(event: ExtensionsChangedEventData): void
  forget(): void
}
/** The other computers the page looked at in this profile. */
const others = new Map<string, OtherComputer>()

function otherComputer(node: string): OtherComputer {
  const known = others.get(node)
  if (known) return known
  const theirs = manage(() => remoteApi(node))
  const store = create<ExtensionsManagement>((set, get) => theirs.state(set, get))
  const made = { store, changed: (event: ExtensionsChangedEventData) => theirs.changed(store.getState, store.setState, event), forget: theirs.forget }
  others.set(node, made)
  return made
}

/** The extensions of another computer (`node`), or of this one. */
export const extensionsOf = (node?: string): ExtensionsManagementStore => (node ? otherComputer(node).store : useExtensionsStore)

/** How often an open page asks another computer whether its extensions changed. */
const FOLLOW_MS = 4_000

/**
 * Keeps another computer's extensions current while the page shows them: this computer hears no event of them, so it
 * asks with a cheap read and reads again only what changed. Returns the end of it.
 */
export function followExtensions(node: string): () => void {
  const { store, changed } = otherComputer(node)
  const { changes } = remoteApi(node)
  let last: ExtensionRevisions | undefined
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const tick = async (): Promise<void> => {
    try {
      if (!document.hidden) {
        const next = await changes()
        if (stopped) return
        if (!last) void store.getState().refresh()
        else if (last.catalog !== next.catalog) changed({ extensionIds: [], reason: 'catalog' })
        if (last && last.revision !== next.revision) {
          const { connections, settings, accounts, keyPools } = store.getState()
          changed({
            extensionIds: [
              ...new Set([
                ...Object.keys(connections),
                ...Object.keys(settings),
                ...Object.values(accounts).map((view) => view.extensionId),
                ...Object.values(keyPools).map((view) => view.extensionId)
              ])
            ],
            reason: 'settings'
          })
        }
        last = next
      }
    } catch {
      // Not reached: the page says so from the computer's status. The first read still shows why it failed.
      if (!stopped && !last) void store.getState().refresh()
    }
    if (!stopped) timer = setTimeout(() => void tick(), FOLLOW_MS)
  }
  void tick()
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}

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
    own.changed(useExtensionsStore.getState, useExtensionsStore.setState, event)
    if (event.reason === 'reconnected') void useExtensionsStore.getState().reattachPanels()
  })
  const offCommand = extensions.onPanelCommand((command) => useExtensionsStore.getState().handlePanelCommand(command))
  return () => {
    offChanged()
    offCommand()
    // The next profile's extensions are read fresh; nothing of this one stays on screen.
    own.forget()
    for (const other of others.values()) other.forget()
    others.clear()
    sessionsSeq += 1
    profileSeq += 1
    useExtensionsStore.setState({ ...NOTHING_READ, selectedExtensionId: null, openSessions: [], activePanelSessionByOwner: {} })
  }
}
