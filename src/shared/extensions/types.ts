/**
 * Shared contracts for Mousse Extensions: the package manifest (`mousse-extension.json`), the signed registry catalog
 * (`registry.json` + `registry.sig.json`), installed state, effective authority, panel sessions and the daemon RPC
 * payloads. Browser-safe: types and plain constants only, no Node imports.
 *
 * Design: `docs/plans/mousse-extensions.md` (sections 3–5).
 */

// ---------------------------------------------------------------------------------------------------------------------
// Platforms, trust, permissions
// ---------------------------------------------------------------------------------------------------------------------

/** A package build target. `universal` runs anywhere; an exact `<platform>-<arch>` target wins over it. */
export type ExtensionPlatformTarget =
  | 'darwin-arm64'
  | 'darwin-x64'
  | 'win32-x64'
  | 'win32-arm64'
  | 'linux-x64'
  | 'linux-arm64'
  | 'universal'

export const EXTENSION_PLATFORM_TARGETS: readonly ExtensionPlatformTarget[] = [
  'darwin-arm64',
  'darwin-x64',
  'win32-x64',
  'win32-arm64',
  'linux-x64',
  'linux-arm64',
  'universal'
]

/**
 * Who stands behind a package. `official`, `verified` and `community` come from a signed registry's publisher record;
 * `local` is a sideloaded package nobody vouched for.
 */
export type ExtensionTrustTier = 'official' | 'verified' | 'community' | 'local'

/** A permission declared without a parameter. */
export type ExtensionFixedPermission =
  | 'skills'
  | 'mcp:remote'
  | 'mcp:local-process'
  | 'system:native-binary'
  | 'sidePanel'
  | 'sidePanel:media'
  | 'sidePanel:keepAlive'
  | 'agent:summon-panel'
  | 'secrets'
  | 'workspace:read'
  | 'workspace:write'

export const EXTENSION_FIXED_PERMISSIONS: readonly ExtensionFixedPermission[] = [
  'skills',
  'mcp:remote',
  'mcp:local-process',
  'system:native-binary',
  'sidePanel',
  'sidePanel:media',
  'sidePanel:keepAlive',
  'agent:summon-panel',
  'secrets',
  'workspace:read',
  'workspace:write'
]

/**
 * What a manifest asks for. `network:<host>` names one exact lower-case hostname (no scheme, port or wildcard) a
 * remote MCP server or a panel's `connectHosts` may reach.
 */
export type ExtensionPermission = ExtensionFixedPermission | `network:${string}`

// ---------------------------------------------------------------------------------------------------------------------
// Manifest (`mousse-extension.json`)
// ---------------------------------------------------------------------------------------------------------------------

/** One skill folder in the package (`<path>/SKILL.md`). Its id in Mousse is `ext:<extensionId>:<id>`. */
export interface ExtensionSkillContribution {
  id: string
  /** Package-relative folder, e.g. `skills/video-editing`. */
  path: string
}

/**
 * A local command line. A string applies to every target; a map names one command per target (`universal` is the
 * fallback). Every command starts with `${extensionRoot}/` and resolves inside the unpacked package.
 */
export type ExtensionCommandSpec = string | Partial<Record<ExtensionPlatformTarget, string>>

interface ExtensionMcpServerBase {
  id: string
  name?: string
  description?: string
  /**
   * True for capability-only servers (for example `searchProviders`) that answer Mousse's private RPCs and expose no
   * agent tools: Mousse hides them from agent `tools/list` and does not start them during ordinary tool listing.
   */
  private?: boolean
}

/** A bundled MCP server Mousse launches as a local child process (needs `mcp:local-process`). */
export interface ExtensionMcpStdioServerContribution extends ExtensionMcpServerBase {
  transport: 'stdio'
  command: ExtensionCommandSpec
  args?: string[]
  /**
   * Values are literal, or use `${secret:<slot>}` (a declared `secret` or `accounts` setting) and `${extensionRoot}`. Nothing
   * else is expanded: `$VAR`, `${VAR}` and `%VAR%` stay literal and the daemon's own environment is never read.
   */
  env?: Record<string, string>
}

/** A remote MCP server over Streamable HTTP or SSE (needs `mcp:remote` and `network:<host>`; HTTPS only). */
export interface ExtensionMcpRemoteServerContribution extends ExtensionMcpServerBase {
  transport: 'http' | 'sse'
  url: string
  /** Same expansion rules as `env` on stdio servers. */
  headers?: Record<string, string>
}

export type ExtensionMcpServerContribution = ExtensionMcpStdioServerContribution | ExtensionMcpRemoteServerContribution

/** What a panel guest may do beyond static HTML/CSS/JS. Every flag defaults to off. */
export interface ExtensionSidePanelCapabilities {
  /** Play local media through `mousse-ext-media://` and use the file picker (needs `sidePanel:media`). */
  media?: boolean
  webgl?: boolean
  workers?: boolean
  /** Adds `'wasm-unsafe-eval'` to the guest's script policy. */
  wasm?: boolean
  /** Hostnames the guest may `fetch`/connect to over HTTPS; each needs `network:<host>`. */
  connectHosts?: string[]
}

/** A sandboxed side panel (`<webview>` guest) the user opens or an agent summons. Needs `sidePanel`. */
export interface ExtensionSidePanelContribution {
  id: string
  title: string
  /** A Mousse icon name. */
  icon?: string
  /** Package-relative HTML entry, e.g. `panel/index.html`. */
  entry: string
  /** `thread` (default): one session per thread or bot chat. `profile`: one shared session for the profile. */
  scope?: 'thread' | 'profile'
  /** Keep the guest alive while hidden (needs `sidePanel:keepAlive`). */
  keepAlive?: boolean
  /** Agents may open it with `extension_panel_open` (needs `agent:summon-panel` and `summonDescription`). */
  summonable?: boolean
  summonDescription?: string
  /** JSON Schema an agent's summon payload must match. */
  summonPayloadSchema?: Record<string, unknown>
  capabilities?: ExtensionSidePanelCapabilities
}

export type ExtensionSettingKind = 'string' | 'boolean' | 'number' | 'select' | 'secret' | 'accounts' | 'secretPool'

/** How people add an account to an `accounts` setting. With both, the app password comes first. */
export interface ExtensionAccountsSpec {
  /**
   * Sign in with Google, each account with its own Google OAuth client (a Personal-mode Desktop app key the person
   * makes). `scopes` are `https://www.googleapis.com/auth/...` or `https://mail.google.com/`; Mousse adds `openid email`.
   * `setupUrl` is where the key is made, `note` one line under the steps.
   */
  google?: { scopes: string[]; setupUrl?: string; note?: string }
  /**
   * An email and a 16-letter Google app password. `createUrl` is where one is made; `note` is one line under the field,
   * linked to `noteUrl`. Mousse asks the extension whether the account works (`EXTENSION_ACCOUNT_CHECK_METHOD`).
   */
  appPassword?: { createUrl?: string; note?: string; noteUrl?: string }
}

/**
 * The MCP request Mousse sends to the extension's server that reads `${secret:<key>}`, with `{ key, account }` (an
 * `ExtensionStoredAccount`): before it saves an app-password account, and later for its status. It is not a tool, so
 * agents never see it. The server answers with an `ExtensionAccountCheck`.
 */
export const EXTENSION_ACCOUNT_CHECK_METHOD = 'mousse/accounts/check'

/** `refused`: the account itself doesn't work. `unreachable`: it couldn't be checked now. `message` is one plain line. */
export interface ExtensionAccountCheck {
  status: 'ok' | 'refused' | 'unreachable'
  message?: string
}

export interface ExtensionSettingOption {
  value: string
  label: string
}

/**
 * A declarative setting shown on the extension's page. `secret` and `accounts` values live in the profile secret store
 * under `ext.<extensionId>.<key>` (need `secrets`) and never have a default. An `accounts` value is the JSON
 * `ExtensionAccountsSecret`, written only by Mousse's account methods; at most one per extension.
 */
export interface ExtensionSettingContribution {
  key: string
  label: string
  kind: ExtensionSettingKind
  description?: string
  required?: boolean
  default?: string | number | boolean
  /** `select` only. */
  options?: ExtensionSettingOption[]
  /** `number` only. */
  minimum?: number
  maximum?: number
  /** `accounts` only. */
  accounts?: ExtensionAccountsSpec
}

/** One search provider backing Mousse's `web_search` tool via private RPC (`mousse/search/v1`). */
export interface ExtensionSearchProviderContribution {
  id: string
  /** Display name shown in Settings (defaults to the extension's name). */
  name?: string
  /** Id of an MCP server declared in `contributes.mcpServers` that handles `mousse/search/v1`. */
  server: string
  /** Contract version (`1`). */
  protocolVersion: 1
  /** Optional `secretPool` setting key holding ordered named API keys managed by Mousse. */
  keyPool?: string
  /** Local/self-hosted provider (starts with external fallback off). Default: false. */
  local?: boolean
  /** Disclosed destinations for privacy notices (required for local-process providers that contact remote APIs). */
  destinations?: string[]
}

/** Public metadata for one named key inside a `secretPool` setting (never includes the secret value). */
export interface ExtensionKeyPoolEntryView {
  id: string
  label: string
  revision: number
  disabled: boolean
  addedAt: string
  updatedAt: string
}

export type SearchKeyAvailabilityState = 'available' | 'exhausted' | 'rate_limited' | 'invalid'

/** Persistent per-profile availability record for one key in a search provider's pool (never holds raw secrets). */
export interface SearchKeyAvailabilityView {
  keyId: string
  revision: number
  state: SearchKeyAvailabilityState
  reason?: string
  /** Verified shared scope id reported by the provider (e.g. team budget id); never guessed. */
  scopeId?: string
  /** ISO timestamp when cooldown/exhaustion expires and one shared probe is allowed again. */
  retryAt?: string
  /** True when the user asked to retry this key (**Check again**) on the next search. */
  probeRequested?: boolean
  updatedAt: string
}

export interface SearchProviderRouteStatus {
  /** Provider identity (`<extensionId>:<providerId>`) or `'free'`. */
  activeRoute: string
  /** True when the last search answered through keyless free search instead of the selected provider. */
  usingFreeFallback: boolean
  /** Plain-language explanation shown in Settings when falling back or degraded. */
  reason?: string
  /** Which engine answered last (e.g. `'exa'`, `'parallel'`, `'free:exa'`, `'free:parallel'`). */
  lastEngine?: string
  updatedAt: string
}

export type SearchProviderMode = 'legacy' | 'free' | 'extension'

export interface SearchProviderSelection {
  mode: SearchProviderMode
  /** Present when `mode === 'extension'`. */
  extensionId?: string
  /** Present when `mode === 'extension'`. */
  providerId?: string
  /**
   * Whether Mousse may fall back to strictly keyless free search when the selected extension's keys are spent,
   * unavailable, or rate-limited. Defaults to `true` for cloud providers and `false` for `local: true` providers.
   */
  fallbackToFree?: boolean
}

/** One key row returned to the UI, combining key-pool metadata with live per-profile availability (zero raw secrets). */
export interface ExtensionKeyPoolRow extends ExtensionKeyPoolEntryView {
  availability: SearchKeyAvailabilityView
}

/** Public view of one `secretPool` setting. */
export interface ExtensionKeyPoolView {
  extensionId: string
  key: string
  keys: ExtensionKeyPoolRow[]
}

/** One installed search extension option shown in Settings → Web search. */
export interface SearchProviderOptionView {
  extensionId: string
  extensionName: string
  providerId: string
  name: string
  local: boolean
  destinations: string[]
  keyPool?: string
  enabledKeyCount: number
  available: boolean
}

/** One verified matching extension eligible to import a saved legacy `web-tool:*` key with user consent. */
export interface LegacySearchMigrationOffer {
  service: 'exa' | 'parallel'
  extensionId: string
  providerId: string
  keyPool: string
  extensionName: string
}

/** Everything Settings → Web search needs to show provider selection, route status, disclosure and migration offers. */
export interface SearchSettingsView {
  selection: SearchProviderSelection
  providers: SearchProviderOptionView[]
  routeStatus?: SearchProviderRouteStatus
  legacyKeys: Array<'exa' | 'parallel'>
  migrationOffers: LegacySearchMigrationOffer[]
  freeDestinations: string[]
}

/** The contribution points v1 understands. Other keys are kept by name in `ignoredContributions`. */
export interface ExtensionContributes {
  skills?: ExtensionSkillContribution[]
  mcpServers?: ExtensionMcpServerContribution[]
  sidePanels?: ExtensionSidePanelContribution[]
  settings?: ExtensionSettingContribution[]
  searchProviders?: ExtensionSearchProviderContribution[]
}

export const EXTENSION_KNOWN_CONTRIBUTIONS: readonly (keyof ExtensionContributes)[] = ['skills', 'mcpServers', 'sidePanels', 'settings', 'searchProviders']

/** A preview screenshot bundled inside an extension package. */
export interface ExtensionManifestScreenshot {
  /** Package-relative raster image path (PNG, WebP or JPEG). */
  path: string
  /** Optional short caption / alt text. */
  alt?: string
}

/** `mousse-extension.json`, as validated. */
export interface ExtensionManifest {
  schemaVersion: 1
  /** Lower-case dotted id, `<publisher>.<name>`, e.g. `acme-video.studio`. */
  id: string
  name: string
  /** Strict semver `MAJOR.MINOR.PATCH[-pre][+build]`. */
  version: string
  publisher: string
  description?: string
  /** What people can do with it, at most 5 short plain lines: "What it can do" on its page before it is set up. */
  highlights?: string[]
  /** `engines.mousse` is a range `satisfiesEngineRange` understands, e.g. `>=0.2.1`. */
  engines: { mousse: string }
  permissions: ExtensionPermission[]
  contributes?: ExtensionContributes
  /** Package-relative icon file. */
  icon?: string
  /** Optional package-relative preview screenshots (at most 6). */
  screenshots?: ExtensionManifestScreenshot[]
  homepage?: string
  license?: string
}

/** The result of validating a manifest. */
export type ExtensionManifestValidation =
  | {
      ok: true
      /** The manifest with only the contribution points v1 understands. */
      manifest: ExtensionManifest
      /** Names of `contributes` keys this version does not understand (sorted). Never fatal. */
      ignoredContributions: string[]
      authority: EffectiveAuthority
    }
  | { ok: false; errors: string[] }

// ---------------------------------------------------------------------------------------------------------------------
// Effective authority
// ---------------------------------------------------------------------------------------------------------------------

/** One local process a manifest can launch. */
export interface EffectiveAuthorityLocalCommand {
  serverId: string
  /** The target the command applies to; `universal` for a single string command. */
  target: ExtensionPlatformTarget
  command: string
  args: string[]
  /** Environment variable names it sets (sorted). */
  envKeys: string[]
}

/** What one panel guest may do. */
export interface EffectiveAuthorityPanelCapabilities {
  panelId: string
  scope: 'thread' | 'profile'
  media: boolean
  webgl: boolean
  workers: boolean
  wasm: boolean
  keepAlive: boolean
  /** Sorted lower-case hostnames. */
  connectHosts: string[]
}

/**
 * Everything a manifest can do, normalized and sorted so two releases compare field by field. Install approval and the
 * update escalation gate are decided on this, not on the permission strings alone.
 */
export interface EffectiveAuthority {
  /** Sorted, unique. */
  permissions: ExtensionPermission[]
  /** Sorted by `serverId`, then `target`. */
  localCommands: EffectiveAuthorityLocalCommand[]
  /** Sorted `https://host[:port]` origins: remote MCP servers and panel `connectHosts`. */
  remoteOrigins: string[]
  /** Sorted secret setting keys. */
  secretSlots: string[]
  /** Sorted by `panelId`. */
  panelCapabilities: EffectiveAuthorityPanelCapabilities[]
  /** Sorted panel ids with `summonable: true`. */
  summonablePanels: string[]
}

/** The parts of `EffectiveAuthority` a diff reports, grouped. */
export interface EffectiveAuthorityDelta {
  permissions: ExtensionPermission[]
  localCommands: EffectiveAuthorityLocalCommand[]
  remoteOrigins: string[]
  secretSlots: string[]
  panelCapabilities: EffectiveAuthorityPanelCapabilities[]
  summonablePanels: string[]
}

/**
 * Previous → next authority. `widened` is true when anything was added or a local command or panel capability changed;
 * such an update waits in `update-pending-approval`. `removed` is informational and never widens.
 */
export interface EffectiveAuthorityDiff {
  widened: boolean
  added: EffectiveAuthorityDelta
  /** Entries whose identity (server + target, or panel) exists in both but whose content differs; holds the new value. */
  changed: Pick<EffectiveAuthorityDelta, 'localCommands' | 'panelCapabilities'>
  removed: EffectiveAuthorityDelta
}

// ---------------------------------------------------------------------------------------------------------------------
// Registries and the signed catalog
// ---------------------------------------------------------------------------------------------------------------------

/** One configured registry (`extensions/registries.json`). Remote registries always carry a pinned Ed25519 key. */
export interface ExtensionRegistryConfig {
  id: string
  name: string
  /** HTTPS URL of `registry.json`. */
  catalogUrl: string
  /** HTTPS URL of `registry.sig.json`; defaults to `registry.sig.json` next to the catalog. */
  signatureUrl?: string
  /** `keyId` → Ed25519 public key as SPKI PEM. Several keys allow rotation. */
  publicKeys: Record<string, string>
  /** The built-in Mousse registry. */
  official: boolean
  enabled: boolean
  addedAt: string
}

/** `registry.sig.json`: a raw detached Ed25519 signature over the exact bytes of `registry.json`. */
export interface ExtensionCatalogSignatureEnvelope {
  schemaVersion: 1
  algorithm: 'ed25519'
  keyId: string
  signatureBase64: string
}

export interface ExtensionCatalogPublisher {
  id: string
  displayName: string
  trustTier: Exclude<ExtensionTrustTier, 'local'>
  verifiedDomain?: string
}

/** One downloadable package for one target. */
export interface ExtensionCatalogArtifact {
  target: ExtensionPlatformTarget
  /** HTTPS URL of the `.mousse-ext` archive. */
  url: string
  /** Exact byte size. */
  size: number
  /** Lower-case hex SHA-256 of the archive bytes. */
  sha256: string
  /** Must equal what the archive's own manifest derives. */
  effectiveAuthority: EffectiveAuthority
}

export interface ExtensionCatalogVersion {
  version: string
  publishedAt: string
  engines: { mousse: string }
  targets: ExtensionCatalogArtifact[]
  /** Pulled by its publisher: not offered for new installs, keeps running where installed. */
  yanked?: boolean
  /** What is new in this version, as plain text. */
  notes?: string
}

/** One preview screenshot listed in a catalog entry. */
export interface ExtensionCatalogScreenshot {
  /** HTTPS image URL (PNG, WebP or JPEG). */
  url: string
  /** Optional short caption / alt text. */
  alt?: string
}

/** Icon names a listing's `features` may use. A name this version doesn't know shows a plain check. */
export const EXTENSION_FEATURE_ICONS = [
  'mail', 'mail-search', 'search', 'write', 'send', 'tag', 'calendar', 'clock', 'file', 'folder', 'image', 'chat',
  'people', 'bell', 'check', 'chart', 'globe', 'lock', 'download', 'code'
] as const
export type ExtensionFeatureIcon = (typeof EXTENSION_FEATURE_ICONS)[number]

/** One thing an extension can do, on its page under "What it can do". */
export interface ExtensionCatalogFeature {
  title: string
  detail?: string
  /** One of `EXTENSION_FEATURE_ICONS`. */
  icon?: string
}

/** One extension's storefront listing and releases. */
export interface ExtensionCatalogEntry {
  id: string
  publisher: string
  name: string
  summary: string
  categories?: string[]
  iconUrl?: string
  /** Optional preview screenshots shown in the Marketplace listing and detail views (at most 6). */
  screenshots?: ExtensionCatalogScreenshot[]
  homepageUrl?: string
  license?: string
  /** Paragraphs, separated by an empty line. */
  description?: string
  /** At most 8. */
  features?: ExtensionCatalogFeature[]
  /** Things to ask for, in a person's words (at most 6). */
  examples?: string[]
  /** Newest first is not required; consumers sort by semver. */
  versions: ExtensionCatalogVersion[]
}

/**
 * A kill-list row. With `extensionId` only, every version is revoked; `version` or `sha256` narrows it; `publisherId`
 * alone revokes everything that publisher shipped.
 */
export interface ExtensionRevocationEntry {
  extensionId?: string
  version?: string
  sha256?: string
  publisherId?: string
  reason: string
  revokedAt: string
}

/** `registry.json`. `catalogVersion` only moves forward; past `expiresAt` new remote installs and updates stop. */
export interface ExtensionCatalog {
  schemaVersion: 1
  registryId: string
  catalogVersion: number
  generatedAt: string
  expiresAt: string
  publishers: ExtensionCatalogPublisher[]
  extensions: ExtensionCatalogEntry[]
  revocations: ExtensionRevocationEntry[]
}

export type ExtensionCatalogValidation = { ok: true; catalog: ExtensionCatalog } | { ok: false; errors: string[] }

// ---------------------------------------------------------------------------------------------------------------------
// Installed state
// ---------------------------------------------------------------------------------------------------------------------

/**
 * `ready`: active. `disabled`: turned off by the user. `update-pending-approval`: an update widens authority and waits
 * for the user (the current generation keeps running). `revoked`: on a kill-list, fenced. `failed`: could not start.
 */
export type ExtensionLifecycleStatus = 'ready' | 'disabled' | 'update-pending-approval' | 'revoked' | 'failed'

/** Where an extension is on for threads: every thread (default), only projects that opt in, or nowhere. */
export type ExtensionThreadPolicy = 'all' | 'project-only' | 'off'

export type ExtensionInstallSource =
  | { kind: 'registry'; registryId: string }
  | { kind: 'local'; /** The archive or folder it was installed from, for display. */ path: string; developerOverride?: boolean }

/** A digest-addressed package generation Mousse can switch back to. */
export interface ExtensionGenerationRef {
  version: string
  target: ExtensionPlatformTarget
  sha256: string
  approvedAuthority: EffectiveAuthority
}

/** One row of `installed.json`. Every mutation bumps `generation`. */
export interface InstalledExtensionRecord {
  extensionId: string
  version: string
  generation: number
  status: ExtensionLifecycleStatus
  source: ExtensionInstallSource
  trustTier: ExtensionTrustTier
  target: ExtensionPlatformTarget
  /** Digest of the active package; its files live in `blobs/<sha256>/`. */
  sha256: string
  manifest: ExtensionManifest
  ignoredContributions: string[]
  /** What the user approved. A newer manifest asking for more waits for approval. */
  approvedAuthority: EffectiveAuthority
  threadPolicy: ExtensionThreadPolicy
  autoUpdate: boolean
  installedAt: string
  updatedAt: string
  rollback?: ExtensionGenerationRef
  pendingUpdate?: ExtensionGenerationRef & { authorityDiff: EffectiveAuthorityDiff }
  revocation?: { reason: string; revokedAt: string }
  failure?: { code: string; message: string }
}

// ---------------------------------------------------------------------------------------------------------------------
// Panel sessions
// ---------------------------------------------------------------------------------------------------------------------

/** Who a panel session belongs to. `thread`/`bot` sessions are per conversation; `profile` is shared. */
export type ExtensionPanelScope = 'thread' | 'bot' | 'profile'

/** Who a mounted panel view acts for. Even a `profile` session's view has one. */
export type ExtensionPanelOwnerKind = 'thread' | 'bot'

/** Durable identity of one panel session. */
export interface ExtensionPanelSessionKey {
  profileId: string
  extensionId: string
  panelId: string
  scopeKind: ExtensionPanelScope
  /** Thread id, bot id, or the profile id for `profile`. */
  scopeId: string
}

/** What MMS keeps for one panel session (and persists, bounded, under `extensions/sessions/`). */
export interface ExtensionPanelSessionSnapshot {
  key: ExtensionPanelSessionKey
  /** Opaque string form of `key` used on the wire and in MCP `_meta`. */
  sessionKey: string
  /** Extension generation the session was last written under. */
  generation: number
  open: boolean
  lastFocusedAt?: string
  /** The last summon payload, already validated against `summonPayloadSchema`. */
  initialPayload?: unknown
  /** Highest `ExtensionPanelEvent.seq` folded into `state`. */
  seq: number
  /** Bounded canonical state from the extension's MCP server (`EXTENSION_PANEL_SNAPSHOT_MAX_BYTES`). */
  state?: unknown
  updatedAt: string
}

/** Single-use permission for one window to mount one panel view; revoked on disable, close or profile switch. */
export interface ExtensionPanelAttachmentLease {
  leaseId: string
  sessionKey: string
  extensionId: string
  panelId: string
  generation: number
  ownerKind: ExtensionPanelOwnerKind
  ownerId: string
  windowId: string
  bindingEpoch: number
  grantEpoch: number
  issuedAt: string
}

/** Largest event payload an extension MCP server may push. */
export const EXTENSION_PANEL_EVENT_MAX_BYTES = 64 * 1024
/** Largest panel snapshot. */
export const EXTENSION_PANEL_SNAPSHOT_MAX_BYTES = 256 * 1024
/** Largest agent summon payload. */
export const EXTENSION_PANEL_SUMMON_PAYLOAD_MAX_BYTES = 64 * 1024

/** A live event from the extension's MCP server (`notifications/mousse/panelEvent`), sequenced by MMS. */
export interface ExtensionPanelEvent {
  extensionId: string
  panelId: string
  sessionKey: string
  /** Monotonic per session, assigned by MMS. */
  seq: number
  event: string
  payload?: unknown
  snapshot?: unknown
  ts: string
}

/** MMS → the window holding (or about to hold) a panel's attachment. */
export type ExtensionPanelCommand =
  | {
      kind: 'open'
      commandId: string
      extensionId: string
      panelId: string
      sessionKey: string
      ownerKind: ExtensionPanelOwnerKind
      ownerId: string
      /** Bring it to the front; false attaches quietly in the background. */
      focus: boolean
      payload?: unknown
    }
  | { kind: 'close'; commandId: string; extensionId: string; panelId: string; sessionKey: string }
  | {
      /** Tear down every guest of the extension (disable, update, revoke, uninstall). */
      kind: 'teardown'
      commandId: string
      extensionId: string
      generation: number
      reason: 'disabled' | 'updated' | 'revoked' | 'uninstalled' | 'rolled-back' | 'disconnected' | 'failed'
    }

/** A user-chosen local media file a panel may stream through `mousse-ext-media://` under a revocable lease. */
export interface ExtensionMediaAssetRef {
  assetId: string
  name: string
  mimeType: string
  size: number
  /** `mousse-ext-media://…` URL, valid only while the panel's lease lives. */
  url: string
}

// ---------------------------------------------------------------------------------------------------------------------
// Daemon RPC and IPC payloads
// ---------------------------------------------------------------------------------------------------------------------

/** One validated preview screenshot served to the renderer as a `data:` URL. */
export interface ExtensionPreviewScreenshot {
  dataUrl: string
  alt?: string
}

/** Request for an extension's logo and preview screenshots (`extensions.media`). */
export interface ExtensionMediaRequest {
  extensionId: string
  registryId?: string
}

export interface ExtensionMediaResponse {
  iconDataUrl?: string
  screenshots: ExtensionPreviewScreenshot[]
}

/** One extension as the Installed list shows it. */
export interface ExtensionSummary {
  record: InstalledExtensionRecord
  /** Latest version the catalog offers for this target, when newer. */
  availableUpdate?: { version: string; authorityDiff: EffectiveAuthorityDiff; notes?: string }
  /** Its listing in the catalog it came from, with the installed version's own date and notes. */
  listing?: Omit<ExtensionCatalogEntry, 'versions'> & { publishedAt?: string; notes?: string }
  /** Bots this extension is connected to (from `BotManifest.extensions`). */
  connectedBotIds: string[]
  /** Its required settings without a value (`accounts`: none connected): it isn't set up yet. */
  missingSettings: string[]
  /** The accounts of its `accounts` setting, each with the last answer about it. */
  accounts: ExtensionAccountRow[]
  /** Its publisher's name in the catalog it came from. */
  publisherName?: string
  /** Validated logo data URL from the installed package or its cached catalog listing. */
  iconDataUrl?: string
  /** Number of preview screenshots available to load for this extension. */
  screenshotCount?: number
}

export interface ExtensionListResponse {
  extensions: ExtensionSummary[]
  registries: ExtensionRegistryConfig[]
}

/** One marketplace row, resolved for this computer's target. */
export interface ExtensionCatalogListing {
  registryId: string
  entry: ExtensionCatalogEntry
  publisher: ExtensionCatalogPublisher
  /** The version and artifact this computer would install, or none when nothing fits. */
  resolved?: { version: string; target: ExtensionPlatformTarget; effectiveAuthority: EffectiveAuthority }
  installedVersion?: string
  revoked: boolean
  /** Validated logo data URL from the local icon cache, when cached. */
  iconDataUrl?: string
}

export interface ExtensionCatalogListRequest {
  registryId?: string
  query?: string
  cursor?: string
}

export interface ExtensionCatalogListResponse {
  listings: ExtensionCatalogListing[]
  nextCursor?: string
  /** Set when a registry's catalog is past `expiresAt`: browsing works, installing does not. */
  staleRegistryIds: string[]
}

export type ExtensionInstallRequest =
  | {
      source: 'registry'
      registryId: string
      extensionId: string
      /** Latest compatible when absent. */
      version?: string
      /** The authority the user saw and approved; install fails if the package derives anything else. */
      approvedAuthority: EffectiveAuthority
    }
  | {
      source: 'local'
      /** Absolute path of a `.mousse-ext` archive, or an unpacked folder in developer mode. */
      path: string
      approvedAuthority: EffectiveAuthority
      /** Digest the user inspected in the preview modal; install refuses if the file changed since preview. */
      expectedSha256?: string
      /** Confirmed takeover of an id a registry owns. */
      developerOverride?: boolean
    }

export interface ExtensionUpdateRequest {
  extensionId: string
  expectedGeneration: number
  /** Required when the update widens authority. */
  approvedAuthority?: EffectiveAuthority
  /** Digest of the pending update the user reviewed; refuses if a different release staged meanwhile. */
  expectedSha256?: string
}

export interface ExtensionSetEnabledRequest {
  extensionId: string
  expectedGeneration: number
  enabled: boolean
}

export interface ExtensionRollbackRequest {
  extensionId: string
  expectedGeneration: number
}

export interface ExtensionUninstallRequest {
  extensionId: string
  expectedGeneration: number
  /** Also delete settings, secrets, `data/` and panel sessions. */
  removeData: boolean
}

export interface ExtensionMutationResponse {
  record?: InstalledExtensionRecord
  generation: number
}

export interface ExtensionRegistryAddRequest {
  name: string
  catalogUrl: string
  signatureUrl?: string
  publicKeys: Record<string, string>
}

export interface ExtensionRegistryRemoveRequest {
  registryId: string
}

/**
 * Thread, project and bot connections of one extension. Bot rows mirror `BotManifest.extensions`; MMS never stores them.
 * `threadAccounts` and a bot's `accounts` are the connected accounts they are limited to; absent: every account.
 */
export interface ExtensionConnectionsView {
  extensionId: string
  threadPolicy: ExtensionThreadPolicy
  threadAccounts?: string[]
  projectOverrides: Array<{ projectId: string; enabled: boolean }>
  mutedThreadIds: string[]
  bots: Array<{ botId: string; name: string; connected: boolean; accounts?: string[] }>
}

export type ExtensionSetConnectionRequest =
  | { extensionId: string; kind: 'threadPolicy'; threadPolicy: ExtensionThreadPolicy }
  | { extensionId: string; kind: 'project'; projectId: string; enabled: boolean | null }
  | { extensionId: string; kind: 'threadMute'; threadId: string; muted: boolean }
  | { extensionId: string; kind: 'bot'; botId: string; connected: boolean }
  /** The accounts a bot, or without `botId` every thread, may use; null: every account, those added later too. */
  | { extensionId: string; kind: 'accounts'; botId?: string; accounts: string[] | null }

export interface ExtensionSettingsView {
  extensionId: string
  /** Non-secret values. */
  values: Record<string, string | number | boolean>
  /** Secret slot → whether a value is stored. Values never leave MMS. */
  secretsSet: Record<string, boolean>
}

/**
 * The stored value of an `accounts` setting (`ext.<extensionId>.<key>`), as the extension reads it through
 * `${secret:<key>}`. Emails are lower case and unique; `default` names one of `accounts` whenever there is one.
 */
export interface ExtensionAccountsSecret {
  v: 1
  default?: string
  accounts: ExtensionStoredAccount[]
}

export type ExtensionStoredAccount =
  | { email: string; method: 'google'; clientId: string; clientSecret: string; refreshToken: string; scopes: string[]; addedAt: string }
  | { email: string; method: 'app-password'; appPassword: string; addedAt: string }

/** One account as the renderer sees it: never a token, secret or password. */
export interface ExtensionAccountRow {
  email: string
  method: 'google' | 'app-password'
  isDefault: boolean
  addedAt: string
  /** After a check: `needs_sign_in` when the saved sign-in or app password is no longer accepted. */
  status?: 'ok' | 'needs_sign_in' | 'unreachable'
}

export interface ExtensionAccountsView {
  extensionId: string
  key: string
  accounts: ExtensionAccountRow[]
}

/**
 * Starts Sign in with Google: a new key (`keyJson`, or `clientId` and `clientSecret`) or an account's saved key (`email`).
 * The window names each attempt to connect an account (`attemptId`), so it can cancel one before the first answer.
 */
export interface ExtensionGoogleSignInStartRequest {
  extensionId: string
  key: string
  attemptId: string
  keyJson?: string
  clientId?: string
  clientSecret?: string
  email?: string
}

/** Checks an email and app password and, only when they work, saves the account. */
export interface ExtensionAppPasswordRequest {
  extensionId: string
  key: string
  attemptId: string
  email: string
  appPassword: string
}

export interface ExtensionSettingsUpdateRequest {
  extensionId: string
  values?: Record<string, string | number | boolean | null>
}

/** `extensions.changes`: values that differ once anything of the extensions (`revision`) or the marketplace (`catalog`) changed. */
export interface ExtensionRevisions {
  revision: string
  catalog: string
}

/** `extensions.changed`: installed state, registries or connections changed; refetch what is shown. */
export interface ExtensionsChangedEventData {
  /** Empty when everything may have changed (e.g. registries). */
  extensionIds: string[]
  reason: 'installed' | 'updated' | 'enabled' | 'disabled' | 'uninstalled' | 'revoked' | 'rolled-back' | 'failed' | 'connections' | 'registries' | 'catalog' | 'settings' | 'reconnected'
}

/** `extensions.panel.listSessions`: the open panels of one owner, or every open panel. */
export interface ExtensionPanelListRequest {
  ownerKind?: ExtensionPanelOwnerKind
  ownerId?: string
}

export interface ExtensionPanelListResponse {
  sessions: ExtensionPanelSessionSnapshot[]
}

/** `extensions.panel.open`. */
export interface ExtensionPanelOpenRequest {
  extensionId: string
  panelId: string
  ownerKind: ExtensionPanelOwnerKind
  ownerId: string
  /** Bring it to the front (default true); false attaches quietly. */
  focus?: boolean
  payload?: unknown
}

/** `shown` when a window was there to take it; otherwise `pending`. */
export interface ExtensionPanelOpenResponse {
  sessionKey: string
  shown: boolean
  pending: boolean
}

/** `extensions.panel.close`. */
export interface ExtensionPanelCloseRequest {
  sessionKey: string
}

export interface ExtensionPanelCloseResponse {
  sessionKey: string
  closed: boolean
}
