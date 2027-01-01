/**
 * `extensions.*` daemon methods (design §6): marketplace, installed extensions, registries, connections and settings.
 * Reads answer any client of the profile. Every change comes from a person, since it installs or configures code that runs
 * here: at a Mousse window on this computer, or at one of another of their computers that has Full control of this one
 * (the routed rows). Bot connections live in `BotManifest.extensions` (`BotStore`), never here:
 * `extensions.setConnection` with `kind: 'bot'` hands them to `setBotConnection`. The accounts each bot, and threads,
 * may use (`kind: 'accounts'`) are the extension's own state (`ExtensionStateStore.readAccess`).
 */
import { compareSemver, diffEffectiveAuthority, EXTENSION_ID_PATTERN, EXTENSION_SETTING_KEY_PATTERN, isSecretSettingKind } from '../../shared/extensions/manifest'
import type {
  EffectiveAuthority,
  ExtensionConnectionsView,
  ExtensionInstallRequest,
  ExtensionKeyPoolView,
  ExtensionListResponse,
  ExtensionMediaResponse,
  ExtensionPreviewScreenshot,
  ExtensionRevisions,
  ExtensionSettingContribution,
  ExtensionSettingsView,
  ExtensionsChangedEventData,
  ExtensionSummary,
  ExtensionThreadPolicy,
  InstalledExtensionRecord,
  SearchProviderOptionView,
  SearchProviderSelection,
  SearchSettingsView
} from '../../shared/extensions/types'
import { DomainRpcError, domainObject, type DomainHandlerRegistry } from '../protocol/domainRegistry'
import type { HandlerContext } from '../protocol/handlers'
import { ExtensionAccountError, type ExtensionAccounts, type GoogleSignInCallback } from './extensionAccounts'
import { ExtensionCatalogError, readPackageImageDataUrl, type ExtensionCatalogService } from './ExtensionCatalogService'
import { ExtensionInstallError, isRecordRunning, type ExtensionInstallerService } from './ExtensionInstallerService'
import { ExtensionKeyPoolError, type ExtensionKeyPool } from './ExtensionKeyPool'
import { ExtensionSecretError, type ExtensionSecrets } from './extensionSecrets'
import { allowedAccounts, ExtensionStoreError, withAccountChoice, type ExtensionStateStore } from './ExtensionStateStore'
import { searchProviderKey, type SearchAvailabilityStore } from './SearchAvailabilityStore'
import type { SearchFailoverRouter } from './SearchFailoverRouter'
import { SearchMigrationError, type SearchKeyMigration } from './SearchKeyMigration'
import { ExtensionTrustError, OFFICIAL_REGISTRY_ID } from './trust'
import { isBotId } from '../../shared/bots/personal/remoteFiles'
import { KEYS, type MethodRefs } from '../../shared/bridge/refDeclarations'
import { ROUTED_METHODS } from '../../shared/bridge/routed'

export const EXTENSIONS_CAPABILITY = 'extensions.v1'

/** What the methods need from one profile. */
export interface ExtensionDomainServices {
  store: ExtensionStateStore
  catalog: ExtensionCatalogService
  installer: ExtensionInstallerService
  secrets: ExtensionSecrets
  /** Other values after every `extensions.changed` (`catalog`: after one about the marketplace), and after the daemon started again. */
  revisions(): ExtensionRevisions
  /** `accounts` settings: Sign in with Google, app passwords, the default account. */
  accounts?: ExtensionAccounts
  /** `secretPool` settings: ordered named API keys. */
  keyPool?: ExtensionKeyPool
  /** Persistent per-profile key availability and search route status. */
  searchAvailability?: SearchAvailabilityStore
  /** Search provider selection and ordered failover router. */
  searchFailover?: SearchFailoverRouter
  /** Locked legacy `web-tool:*` key migration into verified search extensions. */
  searchMigration?: SearchKeyMigration
  /** Refreshes integrations for these extensions and emits `extensions.changed`. */
  changed(reason: ExtensionsChangedEventData['reason'], extensionIds: string[]): Promise<void>
  /** A bot, or without one every thread, may use other accounts now: what was kept from the earlier ones ends. */
  accountsChanged?(extensionId: string, botId: string | undefined): Promise<void>
  /** Bots connected to an extension, read from `BotManifest.extensions` (`BotStore.listExtensionConnections`). */
  botConnections?(extensionId: string): Promise<Array<{ botId: string; name: string; connected: boolean }>>
  /**
   * Connects an extension to a bot, or disconnects it (`BotEngine.setExtensionConnection`): the bot's grant is the one
   * owner. Absent: bot connections can't be changed here.
   */
  setBotConnection?(botId: string, extensionId: string, connected: boolean): Promise<void>
}

const MAX_TEXT = 4096
const MAX_SECRET = 64 * 1024

function fromWindow(context: HandlerContext): void {
  const connection = context.connection
  if (connection?.clientType !== 'gui' && !(connection?.clientType === 'bridge' && connection.bridgeCaller?.fullControl)) {
    throw new DomainRpcError('forbidden', 'Extensions are installed and configured from a Mousse window on this computer.')
  }
}

function refusal(error: unknown): never {
  if (error instanceof DomainRpcError) throw error
  if (
    error instanceof ExtensionInstallError ||
    error instanceof ExtensionCatalogError ||
    error instanceof ExtensionTrustError ||
    error instanceof ExtensionStoreError ||
    error instanceof ExtensionSecretError ||
    error instanceof ExtensionAccountError ||
    error instanceof ExtensionKeyPoolError ||
    error instanceof SearchMigrationError
  ) {
    throw new DomainRpcError(error.code, error.message)
  }
  throw new DomainRpcError('extension_failed', error instanceof Error ? error.message : 'The extension action failed.')
}

function text(value: unknown, key: string, options: { optional?: boolean; max?: number } = {}): string | undefined {
  if (value === undefined && options.optional) return undefined
  if (typeof value !== 'string' || !value || value.length > (options.max ?? MAX_TEXT)) throw new DomainRpcError('invalid_params', `${key} must be text`)
  return value
}

function extensionId(value: unknown): string {
  const id = text(value, 'extensionId')!
  if (!EXTENSION_ID_PATTERN.test(id)) throw new DomainRpcError('invalid_params', 'extensionId is not a valid extension id')
  return id
}

function generation(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new DomainRpcError('invalid_params', 'expectedGeneration must be a whole number')
  return value
}

function bool(value: unknown, key: string): boolean {
  if (typeof value !== 'boolean') throw new DomainRpcError('invalid_params', `${key} must be true or false`)
  return value
}

/** Structure only; the installer compares it canonically with what the package derives. */
function authority(value: unknown): EffectiveAuthority {
  const p = domainObject(value, ['permissions', 'localCommands', 'remoteOrigins', 'secretSlots', 'panelCapabilities', 'summonablePanels'])
  for (const key of ['permissions', 'localCommands', 'remoteOrigins', 'secretSlots', 'panelCapabilities', 'summonablePanels']) {
    if (!Array.isArray(p[key])) throw new DomainRpcError('invalid_params', `approvedAuthority.${key} must be a list`)
  }
  return p as unknown as EffectiveAuthority
}

function threadPolicy(value: unknown): ExtensionThreadPolicy {
  if (value !== 'all' && value !== 'project-only' && value !== 'off') throw new DomainRpcError('invalid_params', 'threadPolicy must be all, project-only or off')
  return value
}

function botIdParam(value: unknown): string {
  const botId = text(value, 'botId', { max: 128 })!
  if (!isBotId(botId)) throw new DomainRpcError('invalid_params', 'botId is not a bot id')
  return botId
}

/** `null` for every account, else at least one: a bot or thread that should have none is switched off instead. */
function accountChoice(value: unknown): string[] | null {
  if (value === null) return null
  if (!Array.isArray(value) || value.length === 0 || value.length > 256) throw new DomainRpcError('invalid_params', 'accounts must be null or a list of accounts')
  return [...new Set(value.map((email) => text(email, 'accounts', { max: 320 })!))]
}

function requireRecord(services: ExtensionDomainServices, id: string): InstalledExtensionRecord {
  const record = services.store.getInstalled(id)
  if (!record) throw new DomainRpcError('not_installed', `${id} is not installed.`)
  return record
}

function settingsOf(record: InstalledExtensionRecord): ExtensionSettingContribution[] {
  return record.manifest.contributes?.settings ?? []
}

/** `extensions.setSecret` and `deleteSecret` write plain secret slots; `accounts` and `secretPool` use their own methods. */
function plainSecretSlot(record: InstalledExtensionRecord, slot: string): void {
  const setting = settingsOf(record).find((item) => item.key === slot)
  if (setting?.kind === 'accounts') {
    throw new DomainRpcError('invalid_params', `${slot} holds accounts; change it with the extensions.accounts methods.`)
  }
  if (setting?.kind === 'secretPool') {
    throw new DomainRpcError('invalid_params', `${slot} holds a key pool; manage it with the key-pool methods.`)
  }
}

function settingKey(value: unknown): string {
  const key = text(value, 'key', { max: 64 })!
  if (!EXTENSION_SETTING_KEY_PATTERN.test(key)) throw new DomainRpcError('invalid_params', 'key is not a setting key')
  return key
}

/** Where another computer listens for its browser: a port of its own loopback, and the state it waits for. */
function signInCallback(value: unknown): GoogleSignInCallback {
  const p = domainObject(value, ['port', 'state'])
  if (typeof p.port !== 'number' || !Number.isInteger(p.port) || p.port < 1 || p.port > 65_535) throw new DomainRpcError('invalid_params', 'callback.port must be a port')
  const state = text(p.state, 'callback.state', { max: 128 })!
  if (!/^[A-Za-z0-9_-]{43,}$/.test(state)) throw new DomainRpcError('invalid_params', 'callback.state is not a sign-in state')
  return { port: p.port, state }
}

function accountsOf(services: ExtensionDomainServices): ExtensionAccounts {
  if (!services.accounts) throw new DomainRpcError('not_supported', 'Accounts can\'t be changed here.')
  return services.accounts
}

function keyPoolOf(services: ExtensionDomainServices): ExtensionKeyPool {
  if (!services.keyPool) throw new DomainRpcError('not_supported', 'Key pools can\'t be changed here.')
  return services.keyPool
}

function searchProviderKeysForSlot(record: InstalledExtensionRecord, slot: string): string[] {
  return (record.manifest.contributes?.searchProviders ?? [])
    .filter((provider) => provider.keyPool === slot)
    .map((provider) => searchProviderKey(record.extensionId, provider.id))
}

function keyPoolView(services: ExtensionDomainServices, record: InstalledExtensionRecord, slot: string): ExtensionKeyPoolView {
  const pool = keyPoolOf(services)
  const providerKey = searchProviderKeysForSlot(record, slot)[0]
  const keys = pool.list(record, slot).map((entry) => ({
    ...entry,
    availability:
      providerKey && services.searchAvailability
        ? services.searchAvailability.getKeyView(providerKey, entry.id, entry.revision)
        : { keyId: entry.id, revision: entry.revision, state: 'available' as const, updatedAt: entry.updatedAt }
  }))
  return { extensionId: record.extensionId, key: slot, keys }
}

function searchStatusView(services: ExtensionDomainServices): SearchSettingsView {
  const selection: SearchProviderSelection = services.searchFailover?.getSelection() ?? { mode: 'legacy' }
  const providers: SearchProviderOptionView[] = []
  for (const record of services.store.listInstalled()) {
    const available = isRecordRunning(record) && services.installer.isGenerationActive(record.extensionId, record.generation)
    for (const provider of record.manifest.contributes?.searchProviders ?? []) {
      const enabledKeyCount =
        provider.keyPool && services.keyPool
          ? services.keyPool.snapshotEligibleKeys(record, provider.keyPool).length
          : 0
      providers.push({
        extensionId: record.extensionId,
        extensionName: record.manifest.name,
        providerId: provider.id,
        name: provider.name ?? record.manifest.name,
        local: provider.local === true,
        destinations: [...(provider.destinations ?? [])],
        ...(provider.keyPool ? { keyPool: provider.keyPool } : {}),
        enabledKeyCount,
        available
      })
    }
  }
  const routeKey =
    selection.mode === 'extension' && selection.extensionId && selection.providerId
      ? searchProviderKey(selection.extensionId, selection.providerId)
      : selection.mode === 'free'
        ? 'free'
        : undefined
  const routeStatus = routeKey ? services.searchAvailability?.getRouteStatus(routeKey) : undefined
  return {
    selection,
    providers,
    ...(routeStatus ? { routeStatus } : {}),
    legacyKeys: services.searchMigration?.listLegacyKeys() ?? [],
    migrationOffers: services.searchMigration?.listOffers() ?? [],
    freeDestinations: ['mcp.exa.ai', 'search.parallel.ai']
  }
}

/** Checks one non-secret value against its declared kind. */
function settingValue(setting: ExtensionSettingContribution, value: unknown): string | number | boolean {
  switch (setting.kind) {
    case 'boolean':
      if (typeof value === 'boolean') return value
      break
    case 'number':
      if (typeof value === 'number' && Number.isFinite(value) && (setting.minimum === undefined || value >= setting.minimum) && (setting.maximum === undefined || value <= setting.maximum)) return value
      break
    case 'select':
      if (typeof value === 'string' && (setting.options ?? []).some((option) => option.value === value)) return value
      break
    case 'string':
      if (typeof value === 'string' && value.length <= MAX_TEXT) return value
      break
    case 'secret':
      throw new DomainRpcError('invalid_params', `${setting.key} is a secret; set it with extensions.setSecret.`)
    case 'accounts':
      throw new DomainRpcError('invalid_params', `${setting.key} holds accounts; change it with the extensions.accounts methods.`)
    case 'secretPool':
      throw new DomainRpcError('invalid_params', `${setting.key} holds a key pool; manage it with the key-pool methods.`)
  }
  throw new DomainRpcError('invalid_params', `${setting.key} must be a valid ${setting.kind}.`)
}

async function settingsView(services: ExtensionDomainServices, record: InstalledExtensionRecord): Promise<ExtensionSettingsView> {
  const stored = await services.store.readSettings(record.extensionId)
  const values: ExtensionSettingsView['values'] = {}
  for (const setting of settingsOf(record)) {
    if (isSecretSettingKind(setting.kind)) continue
    const value = Object.prototype.hasOwnProperty.call(stored, setting.key) ? stored[setting.key] : setting.default
    if (value !== undefined) values[setting.key] = value
  }
  return { extensionId: record.extensionId, values, secretsSet: services.secrets.status(record) }
}

async function connectionsView(services: ExtensionDomainServices, record: InstalledExtensionRecord): Promise<ExtensionConnectionsView> {
  const { overrides, mutes } = await services.store.readConnections()
  const access = services.store.readAccess(record.extensionId)
  const threadAccounts = allowedAccounts(access)
  return {
    extensionId: record.extensionId,
    threadPolicy: record.threadPolicy,
    ...(threadAccounts ? { threadAccounts } : {}),
    projectOverrides: Object.entries(overrides).flatMap(([projectId, row]) => (row[record.extensionId] ? [{ projectId, enabled: row[record.extensionId]!.enabled }] : [])),
    mutedThreadIds: Object.entries(mutes).flatMap(([threadId, ids]) => (ids.includes(record.extensionId) ? [threadId] : [])),
    bots: ((await services.botConnections?.(record.extensionId)) ?? []).map((bot) => {
      const accounts = allowedAccounts(access, bot.botId)
      return { ...bot, ...(accounts ? { accounts } : {}) }
    })
  }
}

/** Required settings nobody gave a value yet. A switch always has one: off. */
function missingSettings(record: InstalledExtensionRecord, view: ExtensionSettingsView): string[] {
  return settingsOf(record)
    .filter((setting) => setting.required && setting.kind !== 'boolean')
    .filter((setting) => (isSecretSettingKind(setting.kind) ? !view.secretsSet[setting.key] : (view.values[setting.key] ?? '') === ''))
    .map((setting) => setting.key)
}

async function listView(services: ExtensionDomainServices): Promise<ExtensionListResponse> {
  const extensions: ExtensionSummary[] = []
  for (const record of services.store.listInstalled()) {
    const accountsKey = settingsOf(record).find((setting) => setting.kind === 'accounts')?.key
    const summary: ExtensionSummary = {
      record,
      connectedBotIds: ((await services.botConnections?.(record.extensionId)) ?? []).filter((bot) => bot.connected).map((bot) => bot.botId),
      missingSettings: missingSettings(record, await settingsView(services, record)),
      accounts: (accountsKey && services.accounts?.view(record, accountsKey).accounts) || []
    }
    let screenshotCount = 0
    let catalogIcon: string | undefined
    if (record.source.kind === 'registry') {
      const cached = await services.catalog.getCached(record.source.registryId).catch(() => undefined)
      const entry = cached?.catalog.extensions.find((item) => item.id === record.extensionId)
      const resolved = entry ? services.catalog.resolveRelease(entry) : undefined
      if (resolved && compareSemver(resolved.release.version, record.version) > 0) {
        const { version, notes } = resolved.release
        summary.availableUpdate = { version, authorityDiff: diffEffectiveAuthority(record.approvedAuthority, resolved.artifact.effectiveAuthority), ...(notes ? { notes } : {}) }
      }
      // One that waits for an answer but was withdrawn or replaced since can't be approved: Update asks about the release offered now.
      if (record.pendingUpdate && record.pendingUpdate.sha256 !== resolved?.artifact.sha256) {
        const { pendingUpdate: _gone, ...rest } = record
        summary.record = { ...rest, status: record.status === 'update-pending-approval' ? 'ready' : record.status }
      }
      if (entry) {
        const { versions, ...listing } = entry
        const installed = versions.find((release) => release.version === record.version)
        summary.listing = { ...listing, ...(installed ? { publishedAt: installed.publishedAt } : {}), ...(installed?.notes ? { notes: installed.notes } : {}) }
      }
      const publisherName = cached?.catalog.publishers.find((publisher) => publisher.id === record.manifest.publisher)?.displayName
        ?? (record.source.registryId === OFFICIAL_REGISTRY_ID ? undefined : 'a source you added')
      if (publisherName) summary.publisherName = publisherName
      screenshotCount = entry?.screenshots?.length ?? 0
      catalogIcon = await services.catalog.iconDataUrl(record.source.registryId, record.extensionId).catch(() => undefined)
    }
    const packageIcon = record.manifest.icon
      ? await readPackageImageDataUrl(services.store.blobDir(record.sha256), record.manifest.icon, 'icon').catch(() => undefined)
      : undefined
    const iconDataUrl = packageIcon ?? catalogIcon
    if (iconDataUrl) summary.iconDataUrl = iconDataUrl
    screenshotCount ||= record.manifest.screenshots?.length ?? 0
    if (screenshotCount > 0) summary.screenshotCount = screenshotCount
    extensions.push(summary)
  }
  return { extensions, registries: await services.catalog.listRegistries() }
}

async function mediaView(services: ExtensionDomainServices, extensionId: string, registryId?: string): Promise<ExtensionMediaResponse> {
  if (registryId) {
    const [iconDataUrl, screenshots] = await Promise.all([
      services.catalog.iconDataUrl(registryId, extensionId).catch(() => undefined),
      services.catalog.screenshotDataUrls(registryId, extensionId).catch(() => [] as ExtensionPreviewScreenshot[])
    ])
    return { ...(iconDataUrl ? { iconDataUrl } : {}), screenshots }
  }
  const record = services.store.getInstalled(extensionId)
  if (!record) return { screenshots: [] }
  const blobDir = services.store.blobDir(record.sha256)
  let iconDataUrl = record.manifest.icon
    ? await readPackageImageDataUrl(blobDir, record.manifest.icon, 'icon').catch(() => undefined)
    : undefined
  const screenshots: ExtensionPreviewScreenshot[] = []
  // The listing's pictures come first: they can change without a new version.
  if (record.source.kind === 'registry') {
    if (!iconDataUrl) iconDataUrl = await services.catalog.iconDataUrl(record.source.registryId, record.extensionId).catch(() => undefined)
    screenshots.push(...await services.catalog.screenshotDataUrls(record.source.registryId, record.extensionId).catch(() => []))
  }
  if (screenshots.length === 0) {
    for (const shot of record.manifest.screenshots ?? []) {
      const dataUrl = await readPackageImageDataUrl(blobDir, shot.path, 'screenshot').catch(() => undefined)
      if (dataUrl) screenshots.push({ dataUrl, ...(shot.alt ? { alt: shot.alt } : {}) })
    }
  }
  return { ...(iconDataUrl ? { iconDataUrl } : {}), screenshots }
}

/** One `extensions.*` method as `registerExtensionMethods` registers it: its references are declared, as every domain method's. */
export type ExtensionMethodHandler<P> = { method: string; refs: MethodRefs; write?: boolean; validate: (params: unknown) => P; handle: (services: ExtensionDomainServices, params: P, context: HandlerContext) => Promise<unknown> }

export function registerExtensionMethods(domains: DomainHandlerRegistry, domainFor: (profileId: string) => Promise<ExtensionDomainServices | undefined>): void {
  const bound = async (binding: { profileId: string } | undefined): Promise<ExtensionDomainServices> => {
    if (!binding) throw new DomainRpcError('profile_required', 'Extensions need a profile')
    const services = await domainFor(binding.profileId)
    if (!services) throw new DomainRpcError('extensions_unavailable', 'Extensions are not available in this profile.')
    return services
  }
  type Handler<P> = ExtensionMethodHandler<P>
  const register = <P>(handler: Handler<P>): void => {
    domains.register({
      method: handler.method,
      refs: handler.refs,
      scope: 'profile',
      capability: EXTENSIONS_CAPABILITY,
      validate: handler.validate,
      async handle(context: HandlerContext, params: P, binding: { profileId: string } | undefined) {
        if (handler.write) fromWindow(context)
        try {
          return await handler.handle(await bound(binding), params, context)
        } catch (error) {
          refusal(error)
        }
      }
    })
  }

  register({
    method: 'extensions.list',
    refs: ROUTED_METHODS['extensions.list'].refs,
    validate: (params) => domainObject(params ?? {}, ['profileId']),
    handle: (services) => listView(services)
  })
  register({
    method: 'extensions.changes',
    refs: ROUTED_METHODS['extensions.changes'].refs,
    validate: (params) => domainObject(params ?? {}, ['profileId']),
    handle: async (services) => services.revisions()
  })
  register({
    method: 'extensions.catalog',
    refs: ROUTED_METHODS['extensions.catalog'].refs,
    validate: (params) => {
      const p = domainObject(params ?? {}, ['profileId', 'registryId', 'query', 'cursor'])
      return { registryId: text(p.registryId, 'registryId', { optional: true }), query: text(p.query, 'query', { optional: true, max: 200 }), cursor: text(p.cursor, 'cursor', { optional: true, max: 64 }) }
    },
    handle: (services, params) => services.catalog.list(params, services.store.listInstalled())
  })
  register({
    method: 'extensions.media',
    refs: ROUTED_METHODS['extensions.media'].refs,
    validate: (params) => {
      const p = domainObject(params, ['profileId', 'extensionId', 'registryId'])
      return { extensionId: extensionId(p.extensionId), registryId: text(p.registryId, 'registryId', { optional: true }) }
    },
    handle: (services, params) => mediaView(services, params.extensionId, params.registryId)
  })
  register({
    method: 'extensions.syncCatalog',
    refs: ROUTED_METHODS['extensions.syncCatalog'].refs,
    write: true,
    // `due`: the page opened, nobody pressed anything (`syncDue`).
    validate: (params) => {
      const p = domainObject(params ?? {}, ['profileId', 'registryId', 'due'])
      return { registryId: text(p.registryId, 'registryId', { optional: true }), due: p.due !== undefined && bool(p.due, 'due') }
    },
    handle: async (services, params) => {
      const results = params.due ? await services.catalog.syncDue() : await services.catalog.sync(params.registryId)
      return {
        results,
        synced: results.filter((result) => result.ok).map((result) => result.registryId),
        failed: results.flatMap((result) => (result.ok ? [] : [{ registryId: result.registryId, message: result.error?.message ?? 'The registry could not be synced.' }]))
      }
    }
  })
  register({
    method: 'extensions.inspectLocal',
    refs: KEYS,
    write: true,
    validate: (params) => ({ path: text(domainObject(params, ['profileId', 'path']).path, 'path')! }),
    handle: (services, params) => services.installer.inspectLocalPackage(params.path)
  })
  register({
    method: 'extensions.install',
    refs: ROUTED_METHODS['extensions.install'].refs,
    write: true,
    validate: (params): ExtensionInstallRequest => {
      const p = domainObject(params, ['profileId', 'source', 'registryId', 'extensionId', 'version', 'approvedAuthority', 'path', 'expectedSha256', 'developerOverride'])
      // Another computer names a listing and no source (`ROUTED_FORBIDDEN_KEYS`): it can install nothing else here.
      if (p.source === 'registry' || p.source === undefined) {
        if (p.path !== undefined || p.developerOverride !== undefined || p.expectedSha256 !== undefined) throw new DomainRpcError('invalid_params', 'A registry install takes no path')
        return { source: 'registry', registryId: text(p.registryId, 'registryId')!, extensionId: extensionId(p.extensionId), version: text(p.version, 'version', { optional: true, max: 128 }), approvedAuthority: authority(p.approvedAuthority) }
      }
      if (p.source === 'local') {
        if (p.registryId !== undefined || p.extensionId !== undefined || p.version !== undefined) throw new DomainRpcError('invalid_params', 'A local install takes only a path')
        const expectedSha256 = text(p.expectedSha256, 'expectedSha256', { optional: true, max: 64 })
        if (expectedSha256 !== undefined && !/^[0-9a-f]{64}$/.test(expectedSha256)) throw new DomainRpcError('invalid_params', 'expectedSha256 must be a 64-character hex digest')
        return { source: 'local', path: text(p.path, 'path')!, approvedAuthority: authority(p.approvedAuthority), ...(expectedSha256 !== undefined ? { expectedSha256 } : {}), ...(p.developerOverride !== undefined ? { developerOverride: bool(p.developerOverride, 'developerOverride') } : {}) }
      }
      throw new DomainRpcError('invalid_params', 'source must be registry or local')
    },
    handle: (services, params) => services.installer.install(params)
  })
  register({
    method: 'extensions.update',
    refs: ROUTED_METHODS['extensions.update'].refs,
    write: true,
    validate: (params) => {
      const p = domainObject(params, ['profileId', 'extensionId', 'expectedGeneration', 'approvedAuthority', 'expectedSha256'])
      const expectedSha256 = text(p.expectedSha256, 'expectedSha256', { optional: true, max: 64 })
      if (expectedSha256 !== undefined && !/^[0-9a-f]{64}$/.test(expectedSha256)) throw new DomainRpcError('invalid_params', 'expectedSha256 must be a 64-character hex digest')
      return { extensionId: extensionId(p.extensionId), expectedGeneration: generation(p.expectedGeneration), ...(p.approvedAuthority !== undefined ? { approvedAuthority: authority(p.approvedAuthority) } : {}), ...(expectedSha256 !== undefined ? { expectedSha256 } : {}) }
    },
    handle: (services, params) => services.installer.update(params)
  })
  register({
    method: 'extensions.setEnabled',
    refs: ROUTED_METHODS['extensions.setEnabled'].refs,
    write: true,
    validate: (params) => {
      const p = domainObject(params, ['profileId', 'extensionId', 'expectedGeneration', 'enabled'])
      return { extensionId: extensionId(p.extensionId), expectedGeneration: generation(p.expectedGeneration), enabled: bool(p.enabled, 'enabled') }
    },
    handle: (services, params) => services.installer.setEnabled(params)
  })
  register({
    method: 'extensions.rollback',
    refs: ROUTED_METHODS['extensions.rollback'].refs,
    write: true,
    validate: (params) => {
      const p = domainObject(params, ['profileId', 'extensionId', 'expectedGeneration'])
      return { extensionId: extensionId(p.extensionId), expectedGeneration: generation(p.expectedGeneration) }
    },
    handle: (services, params) => services.installer.rollback(params)
  })
  register({
    method: 'extensions.uninstall',
    refs: ROUTED_METHODS['extensions.uninstall'].refs,
    write: true,
    validate: (params) => {
      const p = domainObject(params, ['profileId', 'extensionId', 'expectedGeneration', 'removeData'])
      return { extensionId: extensionId(p.extensionId), expectedGeneration: generation(p.expectedGeneration), removeData: bool(p.removeData, 'removeData') }
    },
    handle: (services, params) => services.installer.uninstall(params)
  })
  register({
    method: 'extensions.addRegistry',
    refs: ROUTED_METHODS['extensions.addRegistry'].refs,
    write: true,
    validate: (params) => {
      const p = domainObject(params, ['profileId', 'name', 'catalogUrl', 'signatureUrl', 'publicKeys'])
      const keys = domainObject(p.publicKeys, Object.keys((p.publicKeys as object | undefined) ?? {}).filter((key) => key.length <= 128))
      for (const value of Object.values(keys)) text(value, 'publicKeys', { max: 2048 })
      return { name: text(p.name, 'name', { max: 120 })!, catalogUrl: text(p.catalogUrl, 'catalogUrl', { max: 2048 })!, signatureUrl: text(p.signatureUrl, 'signatureUrl', { optional: true, max: 2048 }), publicKeys: keys as Record<string, string> }
    },
    handle: async (services, params) => {
      const registry = await services.catalog.addRegistry(params)
      // Best effort: fetch its catalog now, so its listings show at once instead of an empty marketplace.
      let syncError: string | undefined
      try {
        const [result] = await services.catalog.sync(registry.id)
        if (result && !result.ok) syncError = result.error?.message ?? 'The registry could not be synced.'
      } catch (error) {
        syncError = error instanceof Error ? error.message : String(error)
      }
      await services.changed('registries', [])
      return syncError === undefined ? { registry } : { registry, syncError }
    }
  })
  register({
    method: 'extensions.removeRegistry',
    refs: ROUTED_METHODS['extensions.removeRegistry'].refs,
    write: true,
    validate: (params) => ({ registryId: text(domainObject(params, ['profileId', 'registryId']).registryId, 'registryId')! }),
    handle: async (services, params) => {
      await services.catalog.removeRegistry(params.registryId)
      await services.changed('registries', [])
      return { ok: true }
    }
  })
  register({
    method: 'extensions.connections',
    refs: ROUTED_METHODS['extensions.connections'].refs,
    validate: (params) => ({ extensionId: extensionId(domainObject(params, ['profileId', 'extensionId']).extensionId) }),
    handle: (services, params) => connectionsView(services, requireRecord(services, params.extensionId))
  })
  register({
    method: 'extensions.setConnection',
    refs: ROUTED_METHODS['extensions.setConnection'].refs,
    write: true,
    validate: (params) => {
      const p = domainObject(params, ['profileId', 'extensionId', 'kind', 'threadPolicy', 'projectId', 'enabled', 'threadId', 'muted', 'botId', 'connected', 'accounts'])
      const id = extensionId(p.extensionId)
      switch (p.kind) {
        case 'threadPolicy':
          return { extensionId: id, kind: 'threadPolicy' as const, threadPolicy: threadPolicy(p.threadPolicy) }
        case 'project':
          return { extensionId: id, kind: 'project' as const, projectId: text(p.projectId, 'projectId', { max: 256 })!, enabled: p.enabled === null ? null : bool(p.enabled, 'enabled') }
        case 'threadMute':
          return { extensionId: id, kind: 'threadMute' as const, threadId: text(p.threadId, 'threadId', { max: 256 })!, muted: bool(p.muted, 'muted') }
        case 'bot':
          return { extensionId: id, kind: 'bot' as const, botId: botIdParam(p.botId), connected: bool(p.connected, 'connected') }
        case 'accounts':
          return { extensionId: id, kind: 'accounts' as const, ...(p.botId === undefined ? {} : { botId: botIdParam(p.botId) }), accounts: accountChoice(p.accounts) }
        default:
          throw new DomainRpcError('invalid_params', 'kind must be threadPolicy, project, threadMute, bot or accounts')
      }
    },
    handle: async (services, params) => {
      const record = requireRecord(services, params.extensionId)
      if (params.kind === 'accounts') {
        const { extensionId: id, botId, accounts } = params
        const key = settingsOf(record).find((setting) => setting.kind === 'accounts')?.key
        if (!key) throw new DomainRpcError('not_supported', `${record.manifest.name} has no accounts.`)
        const connected = accountsOf(services).view(record, key).accounts.map((account) => account.email)
        const unknown = accounts?.find((email) => !connected.includes(email))
        if (unknown !== undefined) throw new DomainRpcError('account_not_found', `${unknown} isn't connected.`)
        if (botId !== undefined && !(await services.botConnections?.(id))?.some((bot) => bot.botId === botId)) throw new DomainRpcError('bot_not_found', 'That bot is not on this computer.')
        await services.store.updateAccess(id, (access) => {
          // A bot that moved here can keep an account that isn't connected here: no window shows it, so none unticks it.
          const elsewhere = (allowedAccounts(access, botId) ?? []).filter((email) => !connected.includes(email))
          return withAccountChoice(access, accounts ? [...accounts, ...elsewhere] : 'all', botId)
        })
        // Their servers end with `changed`, as after any other connection change.
        await services.accountsChanged?.(id, botId)
        await services.changed('connections', [id])
      } else if (params.kind === 'bot') {
        if (!services.setBotConnection) throw new DomainRpcError('not_supported', 'Bots can\'t be connected to extensions here.')
        try {
          await services.setBotConnection(params.botId, params.extensionId, params.connected)
        } catch (error) {
          if (error instanceof DomainRpcError) throw error
          const code = (error as { code?: unknown })?.code
          throw new DomainRpcError(typeof code === 'string' ? code : 'extension_failed', error instanceof Error ? error.message : 'The bot could not be connected.')
        }
        await services.changed('connections', [params.extensionId])
      } else if (params.kind === 'threadPolicy') {
        await services.installer.setThreadPolicy(params.extensionId, params.threadPolicy)
      } else if (params.kind === 'project') {
        await services.store.updateProjectOverrides((current) => {
          const row = { ...(current[params.projectId] ?? {}) }
          if (params.enabled === null) delete row[params.extensionId]
          else row[params.extensionId] = { enabled: params.enabled }
          const next = { ...current, [params.projectId]: row }
          if (Object.keys(row).length === 0) delete next[params.projectId]
          return next
        })
        await services.changed('connections', [params.extensionId])
      } else {
        await services.store.updateThreadMutes((current) => {
          const ids = new Set(current[params.threadId] ?? [])
          if (params.muted) ids.add(params.extensionId)
          else ids.delete(params.extensionId)
          const next = { ...current, [params.threadId]: [...ids].sort() }
          if (ids.size === 0) delete next[params.threadId]
          return next
        })
        await services.changed('connections', [params.extensionId])
      }
      return connectionsView(services, requireRecord(services, params.extensionId))
    }
  })
  register({
    method: 'extensions.settings',
    refs: ROUTED_METHODS['extensions.settings'].refs,
    validate: (params) => ({ extensionId: extensionId(domainObject(params, ['profileId', 'extensionId']).extensionId) }),
    handle: (services, params) => settingsView(services, requireRecord(services, params.extensionId))
  })
  register({
    method: 'extensions.updateSettings',
    refs: ROUTED_METHODS['extensions.updateSettings'].refs,
    write: true,
    validate: (params) => {
      const p = domainObject(params, ['profileId', 'extensionId', 'values'])
      const values = domainObject(p.values ?? {}, Object.keys((p.values as object | undefined) ?? {}).filter((key) => /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key)))
      return { extensionId: extensionId(p.extensionId), values }
    },
    handle: async (services, params) => {
      const record = requireRecord(services, params.extensionId)
      const declared = new Map(settingsOf(record).map((setting) => [setting.key, setting]))
      const next = { ...(await services.store.readSettings(record.extensionId)) }
      for (const [key, value] of Object.entries(params.values)) {
        const setting = declared.get(key)
        if (!setting) throw new DomainRpcError('invalid_params', `${record.extensionId} has no setting named '${key}'.`)
        if (value === null) delete next[key]
        else next[key] = settingValue(setting, value)
      }
      await services.store.writeSettings(record.extensionId, next)
      if (record.status === 'failed') {
        await services.installer.setEnabled({ extensionId: record.extensionId, expectedGeneration: record.generation, enabled: true })
      } else {
        await services.changed('settings', [record.extensionId])
      }
      return settingsView(services, services.store.getInstalled(record.extensionId) ?? record)
    }
  })
  register({
    method: 'extensions.setSecret',
    refs: ROUTED_METHODS['extensions.setSecret'].refs,
    write: true,
    validate: (params) => {
      const p = domainObject(params, ['profileId', 'extensionId', 'slot', 'value'])
      return { extensionId: extensionId(p.extensionId), slot: text(p.slot, 'slot', { max: 64 })!, value: text(p.value, 'value', { max: MAX_SECRET })! }
    },
    handle: async (services, params) => {
      const record = requireRecord(services, params.extensionId)
      plainSecretSlot(record, params.slot)
      services.secrets.set(record, params.slot, params.value)
      // Running servers keep the old value until they restart; a failed extension retries with the new secret.
      if (record.status === 'failed') {
        await services.installer.setEnabled({ extensionId: record.extensionId, expectedGeneration: record.generation, enabled: true })
      } else {
        await services.changed('settings', [record.extensionId])
      }
      return { ok: true }
    }
  })
  register({
    method: 'extensions.deleteSecret',
    refs: ROUTED_METHODS['extensions.deleteSecret'].refs,
    write: true,
    validate: (params) => {
      const p = domainObject(params, ['profileId', 'extensionId', 'slot'])
      return { extensionId: extensionId(p.extensionId), slot: text(p.slot, 'slot', { max: 64 })! }
    },
    handle: async (services, params) => {
      const record = requireRecord(services, params.extensionId)
      plainSecretSlot(record, params.slot)
      services.secrets.delete(record, params.slot)
      await services.changed('settings', [record.extensionId])
      return { ok: true }
    }
  })
  // ---- `accounts` settings --------------------------------------------------------------------------------------------
  // Answers name accounts and their status only: tokens, client secrets and app passwords stay in the secret store.
  const accountTarget = (params: unknown, extra: string[] = []) => {
    const p = domainObject(params, ['profileId', 'extensionId', 'key', ...extra])
    return { p, extensionId: extensionId(p.extensionId), key: settingKey(p.key) }
  }
  register({
    method: 'extensions.accounts.list',
    refs: ROUTED_METHODS['extensions.accounts.list'].refs,
    validate: (params) => accountTarget(params),
    handle: async (services, params) => accountsOf(services).view(requireRecord(services, params.extensionId), params.key)
  })
  register({
    method: 'extensions.accounts.checkStatus',
    refs: ROUTED_METHODS['extensions.accounts.checkStatus'].refs,
    validate: (params) => accountTarget(params),
    handle: (services, params) => accountsOf(services).checkStatus(requireRecord(services, params.extensionId), params.key)
  })
  register({
    method: 'extensions.accounts.startGoogleSignIn',
    refs: ROUTED_METHODS['extensions.accounts.startGoogleSignIn'].refs,
    write: true,
    validate: (params) => {
      const { p, extensionId: id, key } = accountTarget(params, ['attemptId', 'keyJson', 'clientId', 'clientSecret', 'email', 'callback'])
      return {
        extensionId: id,
        key,
        attemptId: text(p.attemptId, 'attemptId', { max: 64 })!,
        keyJson: text(p.keyJson, 'keyJson', { optional: true, max: 16 * 1024 }),
        clientId: text(p.clientId, 'clientId', { optional: true, max: 512 }),
        clientSecret: text(p.clientSecret, 'clientSecret', { optional: true, max: 512 }),
        email: text(p.email, 'email', { optional: true, max: 320 }),
        callback: p.callback === undefined ? undefined : signInCallback(p.callback)
      }
    },
    // The browser is on the computer whose window asks: one of another computer listens there and says where.
    handle: async (services, { callback, ...request }, context) => {
      if ((callback !== undefined) !== (context.connection?.clientType === 'bridge')) throw new DomainRpcError('invalid_params', 'callback names the listener of another computer, and only of one')
      return accountsOf(services).startGoogleSignIn(request, callback)
    }
  })
  register({
    method: 'extensions.accounts.answerGoogleSignIn',
    refs: ROUTED_METHODS['extensions.accounts.answerGoogleSignIn'].refs,
    write: true,
    validate: (params) => {
      const { p, extensionId: id, key } = accountTarget(params, ['attemptId', 'code'])
      return { extensionId: id, key, attemptId: text(p.attemptId, 'attemptId', { max: 64 })!, code: text(p.code, 'code')! }
    },
    handle: async (services, params) => {
      const accounts = accountsOf(services)
      accounts.answerGoogleSignIn(params.extensionId, params.attemptId, params.code)
      const { email } = await accounts.finishGoogleSignIn(params.extensionId, params.attemptId)
      return { email, view: accounts.view(requireRecord(services, params.extensionId), params.key) }
    }
  })
  register({
    method: 'extensions.accounts.finishGoogleSignIn',
    refs: 'none',
    write: true,
    validate: (params) => {
      const p = domainObject(params, ['profileId', 'extensionId', 'key', 'attemptId'])
      return { extensionId: extensionId(p.extensionId), key: settingKey(p.key), attemptId: text(p.attemptId, 'attemptId', { max: 64 })! }
    },
    handle: async (services, params) => {
      const { email } = await accountsOf(services).finishGoogleSignIn(params.extensionId, params.attemptId)
      return { email, view: accountsOf(services).view(requireRecord(services, params.extensionId), params.key) }
    }
  })
  register({
    method: 'extensions.accounts.cancelConnect',
    refs: ROUTED_METHODS['extensions.accounts.cancelConnect'].refs,
    write: true,
    validate: (params) => {
      const p = domainObject(params, ['profileId', 'extensionId', 'attemptId'])
      return { extensionId: extensionId(p.extensionId), attemptId: text(p.attemptId, 'attemptId', { max: 64 })! }
    },
    handle: async (services, params) => ({ cancelled: accountsOf(services).cancelConnect(params.extensionId, params.attemptId) })
  })
  register({
    method: 'extensions.accounts.connectAppPassword',
    refs: ROUTED_METHODS['extensions.accounts.connectAppPassword'].refs,
    write: true,
    validate: (params) => {
      const { p, extensionId: id, key } = accountTarget(params, ['attemptId', 'email', 'appPassword'])
      return { extensionId: id, key, attemptId: text(p.attemptId, 'attemptId', { max: 64 })!, email: text(p.email, 'email', { max: 320 })!, appPassword: text(p.appPassword, 'appPassword', { max: 256 })! }
    },
    handle: (services, params) => accountsOf(services).connectAppPassword(params)
  })
  register({
    method: 'extensions.accounts.setDefault',
    refs: ROUTED_METHODS['extensions.accounts.setDefault'].refs,
    write: true,
    validate: (params) => {
      const { p, extensionId: id, key } = accountTarget(params, ['email'])
      return { extensionId: id, key, email: text(p.email, 'email', { max: 320 })! }
    },
    handle: (services, params) => accountsOf(services).setDefault(requireRecord(services, params.extensionId), params.key, params.email)
  })
  register({
    method: 'extensions.accounts.remove',
    refs: ROUTED_METHODS['extensions.accounts.remove'].refs,
    write: true,
    validate: (params) => {
      const { p, extensionId: id, key } = accountTarget(params, ['email'])
      return { extensionId: id, key, email: text(p.email, 'email', { max: 320 })! }
    },
    handle: (services, params) => accountsOf(services).remove(requireRecord(services, params.extensionId), params.key, params.email)
  })
  // ---- `secretPool` settings (named ordered API keys) ----------------------------------------------------------------
  const keyPoolTarget = (params: unknown, extra: string[] = []) => {
    const p = domainObject(params, ['profileId', 'extensionId', 'key', ...extra])
    return { p, extensionId: extensionId(p.extensionId), key: settingKey(p.key) }
  }
  const withMigrationLock = <T>(services: ExtensionDomainServices, fn: () => Promise<T> | T): Promise<T> =>
    services.searchMigration ? services.searchMigration.runExclusive(fn) : Promise.resolve(fn())
  register({
    method: 'extensions.keyPool.list',
    refs: ROUTED_METHODS['extensions.keyPool.list'].refs,
    validate: (params) => keyPoolTarget(params),
    handle: async (services, params) => keyPoolView(services, requireRecord(services, params.extensionId), params.key)
  })
  register({
    method: 'extensions.keyPool.add',
    refs: ROUTED_METHODS['extensions.keyPool.add'].refs,
    write: true,
    validate: (params) => {
      const { p, extensionId: id, key } = keyPoolTarget(params, ['label', 'secret'])
      return { extensionId: id, key, label: text(p.label, 'label', { max: 80 })!, secret: text(p.secret, 'secret', { max: MAX_SECRET })! }
    },
    handle: (services, params) =>
      withMigrationLock(services, async () => {
        const record = requireRecord(services, params.extensionId)
        keyPoolOf(services).addKey(record, params.key, { label: params.label, secret: params.secret })
        if (record.status === 'failed') {
          await services.installer.setEnabled({ extensionId: record.extensionId, expectedGeneration: record.generation, enabled: true })
        } else {
          await services.changed('settings', [record.extensionId])
        }
        return keyPoolView(services, services.store.getInstalled(record.extensionId) ?? record, params.key)
      })
  })
  register({
    method: 'extensions.keyPool.replace',
    refs: ROUTED_METHODS['extensions.keyPool.replace'].refs,
    write: true,
    validate: (params) => {
      const { p, extensionId: id, key } = keyPoolTarget(params, ['keyId', 'secret', 'label'])
      return {
        extensionId: id,
        key,
        keyId: text(p.keyId, 'keyId', { max: 128 })!,
        secret: text(p.secret, 'secret', { max: MAX_SECRET })!,
        label: text(p.label, 'label', { optional: true, max: 80 })
      }
    },
    handle: (services, params) =>
      withMigrationLock(services, async () => {
        const record = requireRecord(services, params.extensionId)
        keyPoolOf(services).replaceKey(record, params.key, params.keyId, {
          secret: params.secret,
          ...(params.label !== undefined ? { label: params.label } : {})
        })
        if (record.status === 'failed') {
          await services.installer.setEnabled({ extensionId: record.extensionId, expectedGeneration: record.generation, enabled: true })
        } else {
          await services.changed('settings', [record.extensionId])
        }
        return keyPoolView(services, services.store.getInstalled(record.extensionId) ?? record, params.key)
      })
  })
  register({
    method: 'extensions.keyPool.update',
    refs: ROUTED_METHODS['extensions.keyPool.update'].refs,
    write: true,
    validate: (params) => {
      const { p, extensionId: id, key } = keyPoolTarget(params, ['keyId', 'label', 'disabled'])
      return {
        extensionId: id,
        key,
        keyId: text(p.keyId, 'keyId', { max: 128 })!,
        label: text(p.label, 'label', { optional: true, max: 80 }),
        disabled: p.disabled === undefined ? undefined : bool(p.disabled, 'disabled')
      }
    },
    handle: (services, params) =>
      withMigrationLock(services, async () => {
        const record = requireRecord(services, params.extensionId)
        keyPoolOf(services).updateKey(record, params.key, params.keyId, {
          ...(params.label !== undefined ? { label: params.label } : {}),
          ...(params.disabled !== undefined ? { disabled: params.disabled } : {})
        })
        await services.changed('settings', [record.extensionId])
        return keyPoolView(services, record, params.key)
      })
  })
  register({
    method: 'extensions.keyPool.reorder',
    refs: ROUTED_METHODS['extensions.keyPool.reorder'].refs,
    write: true,
    validate: (params) => {
      const { p, extensionId: id, key } = keyPoolTarget(params, ['orderedIds'])
      if (!Array.isArray(p.orderedIds) || p.orderedIds.length > 64) {
        throw new DomainRpcError('invalid_params', 'orderedIds must be a list of key ids')
      }
      const orderedIds = p.orderedIds.map((item) => text(item, 'orderedIds', { max: 128 })!)
      return { extensionId: id, key, orderedIds }
    },
    handle: (services, params) =>
      withMigrationLock(services, async () => {
        const record = requireRecord(services, params.extensionId)
        keyPoolOf(services).reorderKeys(record, params.key, params.orderedIds)
        await services.changed('settings', [record.extensionId])
        return keyPoolView(services, record, params.key)
      })
  })
  register({
    method: 'extensions.keyPool.remove',
    refs: ROUTED_METHODS['extensions.keyPool.remove'].refs,
    write: true,
    validate: (params) => {
      const { p, extensionId: id, key } = keyPoolTarget(params, ['keyId'])
      return { extensionId: id, key, keyId: text(p.keyId, 'keyId', { max: 128 })! }
    },
    handle: (services, params) =>
      withMigrationLock(services, async () => {
        const record = requireRecord(services, params.extensionId)
        keyPoolOf(services).removeKey(record, params.key, params.keyId)
        for (const providerKey of searchProviderKeysForSlot(record, params.key)) {
          await services.searchAvailability?.removeKey(providerKey, params.keyId)
        }
        await services.changed('settings', [record.extensionId])
        return keyPoolView(services, record, params.key)
      })
  })
  register({
    method: 'extensions.keyPool.checkAgain',
    refs: ROUTED_METHODS['extensions.keyPool.checkAgain'].refs,
    write: true,
    validate: (params) => {
      const { p, extensionId: id, key } = keyPoolTarget(params, ['keyId'])
      return { extensionId: id, key, keyId: text(p.keyId, 'keyId', { max: 128 })! }
    },
    handle: async (services, params) => {
      const record = requireRecord(services, params.extensionId)
      const revision = keyPoolOf(services).getKeyRevision(record, params.key, params.keyId)
      if (revision === undefined) throw new DomainRpcError('key_not_found', 'That key is no longer in the pool.')
      for (const providerKey of searchProviderKeysForSlot(record, params.key)) {
        await services.searchAvailability?.requestProbe(providerKey, params.keyId, revision)
      }
      await services.changed('settings', [record.extensionId])
      return keyPoolView(services, record, params.key)
    }
  })
  // ---- Search provider selection & legacy key migration --------------------------------------------------------------
  register({
    method: 'extensions.search.status',
    refs: ROUTED_METHODS['extensions.search.status'].refs,
    validate: (params) => domainObject(params ?? {}, ['profileId']),
    handle: async (services) => searchStatusView(services)
  })
  register({
    method: 'extensions.search.select',
    refs: ROUTED_METHODS['extensions.search.select'].refs,
    write: true,
    validate: (params): SearchProviderSelection => {
      const p = domainObject(params, ['profileId', 'mode', 'extensionId', 'providerId', 'fallbackToFree'])
      const mode = p.mode
      if (mode !== 'legacy' && mode !== 'free' && mode !== 'extension') {
        throw new DomainRpcError('invalid_params', 'mode must be legacy, free, or extension')
      }
      if (mode === 'extension') {
        return {
          mode,
          extensionId: extensionId(p.extensionId),
          providerId: text(p.providerId, 'providerId', { max: 64 })!,
          ...(p.fallbackToFree !== undefined ? { fallbackToFree: bool(p.fallbackToFree, 'fallbackToFree') } : {})
        }
      }
      return { mode }
    },
    handle: (services, params) =>
      withMigrationLock(services, async () => {
        if (!services.searchFailover) throw new DomainRpcError('not_supported', 'Search routing is not available here.')
        if (params.mode === 'extension') {
          const record = requireRecord(services, params.extensionId!)
          const declared = (record.manifest.contributes?.searchProviders ?? []).some((item) => item.id === params.providerId)
          if (!declared) throw new DomainRpcError('invalid_params', `${params.extensionId} does not provide search provider '${params.providerId}'.`)
        }
        await services.searchFailover.setSelection(params)
        await services.changed('settings', params.extensionId ? [params.extensionId] : [])
        return searchStatusView(services)
      })
  })
  register({
    method: 'extensions.search.migrateLegacyKey',
    refs: ROUTED_METHODS['extensions.search.migrateLegacyKey'].refs,
    write: true,
    validate: (params) => {
      const p = domainObject(params, ['profileId', 'service', 'extensionId', 'label'])
      if (p.service !== 'exa' && p.service !== 'parallel') {
        throw new DomainRpcError('invalid_params', 'service must be exa or parallel')
      }
      return {
        service: p.service as 'exa' | 'parallel',
        extensionId: extensionId(p.extensionId),
        label: text(p.label, 'label', { optional: true, max: 80 })
      }
    },
    handle: async (services, params) => {
      if (!services.searchMigration) throw new DomainRpcError('not_supported', 'Search key migration is not available here.')
      await services.searchMigration.migrate(params)
      await services.changed('settings', [params.extensionId])
      return searchStatusView(services)
    }
  })
}
