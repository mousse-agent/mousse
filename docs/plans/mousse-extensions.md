# Mousse Extensions — Architecture & Implementation Plan

> **Base commit checked:** `6340c56cb` (`origin/master`)
> **Related issues:** [#568](https://github.com/mousse-agent/mousse/issues/568) (Extensions foundation), [#569](https://github.com/mousse-agent/mousse/issues/569) (Computer Use extension), [#2823](https://github.com/mousse-agent/mousse/issues/2823) (Keep fixed prompt compact)
> **Status:** Council-reviewed (Opus 5.5 High + GPT 6.2 Sol High, Round 1 findings resolved) — ready for slice implementation

---

## 1. Problem Statement, Flows, and Invariants

### Who Cannot Do What Today
Today, every capability in Mousse—side panels, agent tools, skills, and MCP integrations—is either built into Mousse core or configured manually by hand under Settings. Neither the Mousse team nor third-party developers (including authors of closed-source / IP-protected tools or native-binary tools such as an agentic video editor) can package and distribute a self-contained extension that users discover in a marketplace, install safely in one click, connect to Threads or Bots, and let agents summon into a live, interactive side panel.

### Core User & Agent Flows

1. **Discover & Install from Marketplace:**
   - User clicks **Extensions** in the left navigation rail (`NavigationRail`), opens **Marketplace**, inspects the trust tier (`Official`, `Verified`, `Community`), declared contributions, and derived effective authority (explicitly flagging any local executable), and clicks **Install**.
   - MMS verifies the signed catalog envelope, resolves the matching platform target (`darwin-arm64`, `darwin-x64`, `win32-x64`, `win32-arm64`, `linux-x64`, `linux-arm64`, or `universal`), downloads the HTTPS `.mousse-ext` archive, checks exact byte size and SHA-256 digest, validates the archive's `mousse-extension.json` against the catalog entry and platform launch contract, unpacks safely into a digest-addressed profile blob (`blobs/<sha256>/`), and atomically publishes the new generation.
   - *Failure / Undo:* Failed signature, revocation, digest, path-safety, or manifest checks leave the active generation untouched and clean up staging. Disabling immediately fences dispatch, stops owned MCP stdio processes, revokes media leases, and closes live panel guests without deleting user settings. Uninstalling offers an explicit choice to keep or remove extension data.
2. **Sideload Local Packages & Custom Signed Registries:**
   - Developers or private teams can install a local `.mousse-ext` archive (or unpacked folder in dev mode) via **Extensions → … → Install local package…** (explicitly marked `Local / Unverified`, auto-update off, blocked from hijacking catalog-owned IDs unless developer override is confirmed).
   - Remote custom/private registries must provide a pinned Ed25519 public key (no unsigned remote catalogs).
3. **Connect to Threads, Projects, and Bots:**
   - Installing an extension enables it for **Threads** in that profile by default (with optional per-project overrides and per-thread mute).
   - **Bots are strictly opt-in:** installing an extension never grants any Bot access to its skills, MCP tools, or side panel. Users connect an extension to a Bot through **`BotAboutPanel → Can use → Extensions`**, **`NewBotDialog`**, or **`ExtensionDetailView → Connections → Bots`**—all writing through the single durable Bot authority (`BotStore` / `BotManifest.extensions`). Disconnecting a Bot revokes access immediately, including mid-turn.
4. **Open or Summon a Live Side Panel (Thread or Bot Chat):**
   - User opens an extension panel from the `+` surface picker in `MainViewTabs` (Thread) or `BotSidePanel` (Bot), OR an authorized agent calls `extension_panel_open(extensionId, panelId, payload?, focus?)`.
   - MMS owns the open-panel session record, so summons succeed even when no GUI window is attached (returning `{ shown: false, pending: true }` and mounting automatically when a qualifying window binds or restarts). If the calling thread is not the active thread, the GUI attaches the tab quietly in the background without stealing focus.
   - Panel sessions are scoped **per-thread / per-bot** by default (or `scope: "profile"` neutral shared session with per-attachment principal isolation).
5. **Real-Time Two-Way Interaction (Agentic Video Editor Loop):**
   - Agent invokes an extension MCP tool (e.g., `trim_clip`, `seek_playhead`, `add_caption`). MMS injects server-derived caller context in `_meta["mousse/session"] = { sessionKey, ownerKind, ownerId, workspaceRoot }`.
   - The extension's MCP server (a bundled closed-source native engine, Node script, or remote Streamable HTTP server) mutates that exact session's timeline and emits an MCP notification `notifications/mousse/panelEvent { sessionKey, event, payload, snapshot? }` back on the same connection.
   - MMS validates ownership, assigns a monotonic `seq`, caches the bounded snapshot, and pushes `extension.panelEvent` strictly to GUI connections holding an active attachment lease for that `sessionKey`. The `<webview>` updates live mid-turn.
   - User picks local video clips via `window.mousseExtension.media.pickFiles()` (user gesture → native OS dialog → MMS revocable session media lease) and scrubs 60fps previews via `mousse-ext-media://` HTTP `206` byte-range streaming. Panel actions calling the extension's MCP tools pass through the same owner-aware dispatch fence as agent calls.
6. **Update, Permission Escalation & Rollback:**
   - Update checks compare **normalized effective authority** (not just permission strings—including new MCP servers, commands, `connectHosts`, secret slots, or panel capabilities). Any widening transitions the update to `update-pending-approval` and pauses auto-update.
   - Rollback re-verifies the stored rollback digest, revocation list, and approved authority before switching generations.

### Checkable Invariants (Rules That Must Hold)

1. **Single owner per state:** MMS owns catalog caches, digest-addressed package blobs, profile/project/thread extension state, extension settings/secrets, open panel session records, media leases, and MCP processes. `BotStore` / `BotManifest` is the **sole** durable owner of Bot ↔ Extension connections (zero duplicate bot links in `ExtensionStateStore`). Electron owns only window layout and bounded guest `<webview>` slots.
2. **One honest backend model & zero untrusted JS in core:** Extension code never runs inside the Electron renderer, Electron main process, or MMS daemon event loop. UI panels run in isolated `<webview>` guests (`sandbox`, `contextIsolation`, `webSecurity`, default-deny network/permission/navigation/WebRTC policy). Backend compute runs solely through the extension's **MCP server** (local stdio executable/Node script or remote HTTPS/SSE)—no duplicate Node Extension Host process in v1. Any local stdio server or native binary is transparently labeled *"Runs a local program on your computer"* with explicit consent; capability enforcement is claimed only for sandboxed `<webview>` panels and MMS-brokered APIs, never as an OS sandbox over local executables.
3. **Cryptographic catalog & artifact verification before extraction:** Remote registries require a pinned Ed25519 public key and a raw detached Ed25519 signature over the exact `registry.json` bytes (`registry.sig.json`), plus monotonic `catalogVersion`, non-expired `expiresAt` (blocks new remote installs/updates; existing installs keep working offline), and revocation check (checked on install, update, rollback, and startup). Downloaded HTTPS bytes must match exact byte size and SHA-256 digest; equal version with different digest is rejected; internal `mousse-extension.json` must match catalog `id`, `version`, `platform`, `engines`, and derived effective authority before extraction.
4. **Forward-compatible manifest:** `mousse-extension.json` carries `schemaVersion` and `engines.mousse`. Unknown keys under `contributes` are preserved as `ignoredContributions` and never fail validation (preserving forward compatibility with [#568](https://github.com/mousse-agent/mousse/issues/568)).
5. **Scoped secrets & restricted MCP transport:** Extension secret slots live under a private namespace `ext.<extensionId>.<slotKey>` bound exclusively by the user—an extension can never name or read arbitrary profile secrets like `OPENAI_API_KEY`. Extension MCP launches use a dedicated restricted transport path that expands ONLY `${secret:<declaredSlot>}` and `${extensionRoot}`, never reads `$VAR`/`${VAR}`/`%VAR%` from daemon `process.env`, strips loader/injection env vars (`NODE_OPTIONS`, `LD_PRELOAD`, `DYLD_*`), and validates HTTPS + declared `network:<host>` on remote URLs and redirects.
6. **Effective-authority escalation gate:** An update that widens effective authority (new permissions, new local executable/command, new remote host, new secret slot, new panel capability) never auto-installs silently; it pauses in `update-pending-approval` with an explicit diff.
7. **Strict opt-in Bot isolation:** Extension Skills (`source: 'extension'`) and Extension MCP servers (`source: 'extension'`) are structurally excluded from `BotEngine`'s `allSkills` and default-MCP expansions. They are visible and callable by a Bot (and threads/subagents launched by that Bot, resolved via `ownBotOf`) **only** when explicitly present in the Bot's compiled `BotManifest.extensions` grant and not toggled off in `BotStore.disabledPermissions()`. Disabling immediately denies the next tool or skill call mid-turn.
8. **Lease-bound panel & media isolation:** Panel `<webview>` guests run in a bounded pool of reusable slot partitions, attached via main-issued single-use MMS leases with explicit `will-attach-webview`, `webRequest.onBeforeRequest`, permission/device/popup/download/navigation denial, and WebRTC blocking (forbidding fallback to the Browser webview branch). Both `mousse-ext://` (package assets) and `mousse-ext-media://` (seekable `206`/`416` media) proxy bytes from MMS under revocable leases that pin opened regular file generations and **abort in-flight reads immediately** on revoke, close, or profile switch.
9. **Serialized generation lifecycle & atomic transitions:** Every install, enable, disable, update, rollback, revoke, and uninstall is serialized per `(profileId, extensionId)` with `expectedGeneration`: fence old generation → stop owned MCP process tree and wait for exit (safe on Windows) → verify digest/revocation → atomically commit `installed.json` (`generation + 1`) → invalidate `SkillsRegistry` & `RelayCatalog` → deferred journaled blob GC.
10. **Compact prompt footprint:** Installing extensions exposes at most 2 first-party panel tools (`extension_panel_list` and `extension_panel_open`), marked `unavailable` whenever no summonable panel is eligible for the turn. `extension_panel_list` is paginated and returns full payload schemas on demand. Extension MCP tools participate in Pi's existing optional-tool catalogue without inflating the fixed prompt ([#2823](https://github.com/mousse-agent/mousse/issues/2823)).

### Scope Boundaries & Relationship to #568 and #569
- **In scope for v1:** Left navigation rail `Extensions` page (Marketplace + Installed + Detail/Connections + Sideload + Custom Signed Registries), signed GitHub manifest-only registry format, closed-source & platform-specific `.mousse-ext` packaging, Skills + MCP servers + agent-summonable sandboxed Side Panels (with live `panelEvent` push + seekable `mousse-ext-media://` + user file picker), declarative Settings + scoped Secrets, `@mousse/extension-sdk` panel contract, and first-class Thread + opt-in Bot integration.
- **Explicit #568 scope delta (deferred to v2+, manifest-ready):** Custom left-rail pages (will need an isolated page mount adapter), app themes/fonts (declarative token schema), global command palette / shortcuts, Git-URL installer, and terminal/composer/background thread hooks (typed event/action transport without in-process extension callbacks). Unknown `contributes` keys are ignored cleanly so v1 manifests remain forward-compatible, and we will record this phased scope update on [#568](https://github.com/mousse-agent/mousse/issues/568).
- **Explicit #569 (Computer Use) boundary:** Mousse already ships built-in Computer Use (`src/mms/computerUse/*`, app-tool family `'computer'` in `src/mms/run/mcp/appTools/index.ts:84`). Migrating Computer Use out of core into an extension requires an explicit follow-up decision plus extension-owned OS permission diagnostics (`screen`/`input`) and signed external daemon attribution on macOS; built-in Computer Use stays untouched in v1.
- **Deferred from v1:** Phone/mobile extension execution, OS-level container sandboxing around native binaries, `botPresets` wizard, MCP `_meta.moussePanelSummon` implicit hints (agents call `extension_panel_open` explicitly), and folder-watching hot-reload.

---

## 2. System Architecture & Topology

```mermaid
flowchart TB
  subgraph Registry["Public GitHub Repo (mousse-extensions) / Signed Custom Registries"]
    RManifests["extensions/&lt;pub&gt;.&lt;name&gt;/{listing,releases}.json"]
    RCI["CI Validate + Ed25519 Sign"]
    RIndex["registry.json + registry.sig.json"]
    RManifests --> RCI --> RIndex
  end

  subgraph VendorHost["Publisher HTTPS Host (GitHub Releases / Vendor CDN)"]
    VPackage[".mousse-ext (ZIP) per target (closed or open source)"]
  end

  subgraph MMS["Mousse Daemon (MMS — src/mms/extensions/)"]
    CatalogSvc["ExtensionCatalogService (Ed25519 + monotonic + expiry + revocations)"]
    InstallerSvc["ExtensionInstallerService (HTTPS + SHA-256 + Win-safe ZIP + digest blobs + generation FSM)"]
    StateStore["ExtensionStateStore (profile, project overrides, thread mutes, settings)"]
    IntBridge["ExtensionIntegrationBridge (SkillsRegistry + restricted McpRegistry/McpManager)"]
    PanelSess["ExtensionPanelSessionService (open tabs, snapshots, seq panelEvent bus, revocable media leases)"]
    AppTools["App Tools: extension_panel_list / extension_panel_open"]
    BotAuth["BotStore / BotManifest.extensions (sole owner of Bot connections)"]
  end

  subgraph Backend["Extension Backend (Single Model: MCP Server)"]
    McpProc["Bundled Native Binary / Local stdio MCP OR Remote HTTPS/SSE MCP"]
  end

  subgraph Electron["Electron Client (src/main/ + src/preload/ + src/renderer/)"]
    GuiCtrl["GuiMmsController + protocolEventBridge"]
    PanelMgr["ExtensionPanelRuntimeManager (bounded slot pool, mousse-ext://, default-deny)"]
    MediaProxy["ExtensionMediaProxy (mousse-ext-media:// HTTP 206 Range via MMS lease)"]
    RailUI["NavigationRail → ExtensionsPage (Installed / Marketplace / Detail + Connections)"]
    ThreadHost["MainViewTabs / MainViewPanel (Thread host adapter)"]
    BotHost["NewBotDialog / BotAboutPanel / BotSidePanel (Bot host adapter)"]
  end

  RIndex --> CatalogSvc
  VPackage --> InstallerSvc
  CatalogSvc --> InstallerSvc
  InstallerSvc --> StateStore
  StateStore --> IntBridge
  StateStore --> PanelSess
  BotAuth --> IntBridge
  BotAuth --> PanelSess
  IntBridge <-->|MCP call + _meta session / notifications panelEvent| McpProc
  McpProc -.->|notifications/mousse/panelEvent| PanelSess
  AppTools --> PanelSess
  PanelSess <-->|Unix socket / Named pipe| GuiCtrl
  GuiCtrl <--> PanelMgr
  GuiCtrl <--> MediaProxy
  GuiCtrl <--> RailUI
  PanelMgr --> ThreadHost
  PanelMgr --> BotHost
  MediaProxy --> PanelMgr
```

---

## 3. Registry, Packaging, Manifest, and Trust Specification

### 3.1 Registry Repository Layout (`mousse-agent/mousse-extensions`)

Stores **only metadata and release manifests—never extension source code or binaries**:

```text
mousse-extensions/
├── publishers/
│   ├── mousse.json              # id, displayName, trustTier, verifiedDomain, optional publisherPubKey
│   └── acme-video.json
├── extensions/
│   └── acme-video.studio/
│       ├── listing.json         # Storefront metadata: name, summary, categories, iconUrl, homepageUrl, license
│       └── releases.json        # Append-only releases with per-target URLs, size, sha256, engines, effectiveAuthority
├── revocations.json             # Kill-list: [{ extensionId, version?, publisherId?, reason, revokedAt }]
├── dist/                        # Built & published by GitHub Actions
│   ├── registry.json            # Compiled catalog with monotonic catalogVersion, generatedAt, expiresAt
│   └── registry.sig.json        # { schemaVersion: 1, algorithm: "ed25519", keyId, signatureBase64 }
└── scripts/
    └── build-registry.mjs       # Validates schemas, pins sha256/size, compiles & Ed25519-signs dist/
```

### 3.2 Cryptographic Verification (`src/mms/extensions/trust.ts`)

- **Important module boundary:** `trust.ts` uses Node 24's built-in `node:crypto` and lives strictly under `src/mms/extensions/trust.ts` (never re-exported from `src/shared/extensions/` so renderer bundles never pull Node crypto).
- **Detached Ed25519 signature (`registry.sig.json`):** Verified directly with `crypto.verify(null, rawCatalogUtf8Bytes, pinnedKeyObject, Buffer.from(signatureBase64, 'base64'))`. No minisign-vs-raw-Ed25519 mismatch.
- **Pinned official keys:** Shipped as a map of `keyId -> SPKI PEM` supporting zero-downtime key rotation. Custom remote registries require supplying their Ed25519 public key when added.
- **Single freshness/revocation store:** Stored exclusively in `profiles/<id>/extensions/catalog-cache/<registryHash>.json` (`lastSeenCatalogVersion`, `verifiedAt`, `expiresAt`, `revocations`, `extensions`).
  - `catalogVersion < lastSeenCatalogVersion` → rejected (anti-rollback).
  - `now > expiresAt` → blocks new remote installs and updates with an actionable message; **already-installed extensions continue running offline**.
  - Equal `extensionId@version` with a different `sha256` than an already installed or cached release → rejected.
  - Revocations are checked on install, update, rollback, and daemon startup; revoked active versions are immediately fenced/disabled with a clear user notice.
- **Catalog icon hygiene:** MMS fetches and caches catalog icons (bounded ≤ 256 KiB, PNG/WebP/SVG-sanitized check) under `catalog-cache/icons/` so the renderer never hot-links arbitrary publisher CDNs. `README.md` renders as sanitized Markdown with raw HTML disabled.

### 3.3 Package Format (`.mousse-ext`) & Windows-Safe Extraction

A `.mousse-ext` file is a ZIP archive verified by exact byte size + SHA-256 **before** extraction via `yauzl`:

```text
acme-video-studio-1.4.0-darwin-arm64.mousse-ext (ZIP)
├── mousse-extension.json        # Authoritative manifest
├── icon.png                     # Optional local icon (≤ 256 KiB)
├── README.md                    # Optional offline readme
├── skills/<skillId>/SKILL.md    # Optional Mousse skills
├── panel/                       # Optional multi-file static UI bundle (HTML/JS/CSS/WASM/Workers)
│   ├── index.html
│   └── app.js
└── bin/                         # Optional bundled closed-source/native executable or Node script
    └── acme-render-engine       # (.exe on win32 targets)
```

- **Windows-safe extraction rules (enforced on both ZIPs and local sideload copies):**
  - Reject absolute paths, UNC paths, `..` traversal, backslashes normalized cleanly, symlinks/reparse points, and NTFS Alternate Data Streams (`:`).
  - Reject Windows reserved device basenames (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`, with or without extensions) and trailing dots/spaces on any path segment.
  - Reject duplicate entries (including case-insensitive collisions on case-sensitive hosts).
  - Enforce total file count (≤ 2,000) and total uncompressed byte cap (≤ 512 MiB) to stop zip bombs.
  - Validate every declared local `command` path resolves inside the unpacked blob, exists as a regular file, matches the target OS executable convention (`.exe`/`.cmd` or bundled Node entry on `win32`; `chmod 0o755` on POSIX), and launches shell-free (`shell: false`).

### 3.4 Extension Manifest (`mousse-extension.json`) & Effective Authority

```json
{
  "schemaVersion": 1,
  "id": "acme-video.studio",
  "name": "Acme Video Studio",
  "version": "1.4.0",
  "publisher": "acme-video",
  "description": "Agentic timeline video editor with live preview",
  "engines": { "mousse": ">=0.2.1" },
  "permissions": [
    "skills",
    "mcp:local-process",
    "system:native-binary",
    "sidePanel",
    "sidePanel:media",
    "sidePanel:keepAlive",
    "agent:summon-panel",
    "secrets"
  ],
  "contributes": {
    "skills": [
      { "id": "video-editing", "path": "skills/video-editing" }
    ],
    "mcpServers": [
      {
        "id": "video-engine",
        "name": "Acme Video Engine",
        "transport": "stdio",
        "command": {
          "darwin-arm64": "${extensionRoot}/bin/acme-render-engine",
          "linux-x64": "${extensionRoot}/bin/acme-render-engine",
          "win32-x64": "${extensionRoot}/bin/acme-render-engine.exe"
        },
        "args": ["--mcp"],
        "env": {
          "ACME_LICENSE_KEY": "${secret:licenseKey}"
        }
      }
    ],
    "sidePanels": [
      {
        "id": "editor",
        "title": "Video Editor",
        "icon": "film",
        "entry": "panel/index.html",
        "scope": "thread",
        "keepAlive": true,
        "summonable": true,
        "summonDescription": "Open or focus the live timeline video editor.",
        "summonPayloadSchema": {
          "type": "object",
          "properties": {
            "projectFile": { "type": "string" },
            "seekSeconds": { "type": "number" }
          },
          "additionalProperties": false
        },
        "capabilities": {
          "media": true,
          "webgl": true,
          "workers": true,
          "wasm": false,
          "connectHosts": []
        }
      }
    ],
    "settings": [
      {
        "key": "licenseKey",
        "label": "License key",
        "kind": "secret",
        "required": false,
        "description": "Stored in Mousse's secret store for this extension only"
      },
      {
        "key": "proxyQuality",
        "label": "Preview proxy quality",
        "kind": "select",
        "default": "720p",
        "options": [
          { "value": "480p", "label": "480p (Fast)" },
          { "value": "720p", "label": "720p (Balanced)" },
          { "value": "1080p", "label": "1080p (Sharp)" }
        ]
      }
    ]
  }
}
```

- **Strict manifest-to-permission consistency:** Validator derives `EffectiveAuthority` from `contributes` and rejects any manifest missing a required permission (e.g., `contributes.skills` requires `'skills'`, `mcpServers` stdio requires `'mcp:local-process'`, `mcpServers` remote requires `'mcp:remote'` + matching `'network:<host>'`, `settings` with `kind: 'secret'` requires `'secrets'`, `sidePanels` with `capabilities.media` requires `'sidePanel:media'`, `summonable: true` requires `'agent:summon-panel'`).
- **Effective Authority Diff:** Stored as a canonical normalized structure `{ permissions, localCommands, remoteOrigins, secretSlots, panelCapabilities, summonablePanels }`. Comparing two releases diffs the full `EffectiveAuthority`, so changing an MCP command, adding a remote host, adding a secret slot, or enabling media/WASM always triggers `update-pending-approval`.
- **Unknown `contributes` keys:** Captured in `ignoredContributions: string[]`, never fatal.

---

## 4. Storage Layout, Digest Blobs & Generation State Machine

All extension storage lives strictly under `ProfilePaths.extensionsDir` (`~/.mousse/profiles/<profileId>/extensions/`) so one profile owns its blobs, locks, and lifecycle with zero cross-profile races or refcount bugs:

```text
~/.mousse/profiles/<profileId>/extensions/
├── registries.json                           # Configured registries (official + custom signed URLs & pinned pubkeys)
├── catalog-cache/
│   ├── <registryHash>.json                   # Verified catalog + lastSeenCatalogVersion + revocations
│   └── icons/<sha256>.png                    # Bounded locally cached icons
├── blobs/
│   └── <sha256>/                             # Content-addressed immutable unpacked package (unique per verified digest)
├── staging/
│   └── <uuid>/                               # Temporary extraction area, cleaned on abort or startup
├── installed.json                            # Durable state: generation, digest, registryId, approvedAuthority, rollback, enabled
├── gc-journal.json                           # Pending blob deletions (retried on startup if locked on Windows)
├── project-overrides.json                    # Map<projectId, Record<extensionId, { enabled: boolean }>>
├── thread-mutes.json                         # Map<threadId, string[]>
├── settings/<extensionId>.json               # Non-secret declarative settings (secrets live in profiles/<id>/secrets/ as ext.<id>.<slot>)
├── data/<extensionId>/                       # Extension-private durable data folder
└── sessions/
    └── <extHash>/<panelHash>/<scopeKind>-<scopeId>.json  # Windows-safe (no ':') canonical panel session snapshots
```

### Serialized Generation Lifecycle (Per `(profileId, extensionId)`)
Every mutation (`install`, `enable`, `disable`, `update`, `rollback`, `revoke`, `uninstall`) acquires an in-process per-extension async mutex and validates `expectedGeneration`:
1. **Fence old generation:** Increment in-memory fence so all new MCP dispatches, skill loads, panel attachments, and media reads for the old generation fail fast.
2. **Teardown live resources:** Close extension MCP connections and await stdio child-process exit (releasing Windows executable locks), revoke all media leases (aborting in-flight reads), and signal Electron to tear down live guest panels.
3. **Verify target:** For `install`/`update`/`rollback`, re-verify blob SHA-256, non-revoked status, engine range, and `approvedAuthority`.
4. **Atomic publish:** Write `installed.json.tmp` → `fsync` → `rename` to `installed.json` with `generation = prev + 1`.
5. **Reconcile integrations:** Invalidate `SkillsRegistry` & `RelayCatalog` (bumping relay revision) and emit `extensions.changed`.
6. **Deferred GC:** Append unreferenced old blob hashes to `gc-journal.json` and prune asynchronously (retried on daemon boot if Windows held a transient handle).

---

## 5. Runtime Subsystems

### 5.1 Unified Backend: Extension MCP Servers with Session Context & Live Panel Events

Instead of running a second Node Extension Host alongside MCP servers, **every extension's MCP server is its single backend authority** (whether a bundled closed-source native executable, bundled Node `.mjs` script, or remote Streamable HTTP/SSE server):

1. **Per-call caller context (`_meta["mousse/session"]`):**
   - In `McpManager.callTool()` (`src/mms/integrations/mcp/McpManager.ts`), when invoking a `source: 'extension'` server, MMS injects server-derived metadata into the MCP `tools/call` params:
     ```json
     {
       "name": "trim_clip",
       "arguments": { "start": 14.0, "end": 17.0 },
       "_meta": {
         "mousse/session": {
           "extensionId": "acme-video.studio",
           "sessionKey": "thread:<threadId>",
           "ownerKind": "thread",
           "ownerId": "<threadId>",
           "workspaceRoot": "/path/to/project/or/bot/files"
         }
       }
     }
     ```
   - A single long-lived engine process (e.g., an FFmpeg/Rust video engine) cleanly serves multiple concurrent Threads and Bots without cross-session corruption because every call carries MMS-verified `sessionKey` and `workspaceRoot`. (For Bots, `workspaceRoot` resolves to the Bot's own files folder.)
2. **Live server-to-panel push (`notifications/mousse/panelEvent`):**
   - `McpManager` registers a notification handler on `source: 'extension'` MCP client connections for method `notifications/mousse/panelEvent` with payload `{ panelId, sessionKey, event, payload, snapshot? }`.
   - MMS verifies the notification came from the active connection belonging to `extensionId` and matches an existing session of that extension, rate-limits/size-caps payloads (64 KiB event, 256 KiB snapshot), assigns a monotonic `seq`, updates the session's bounded replay ring (last 64 events) + debounced durable snapshot (≤ 1 write/sec), and pushes `extension.panelEvent` **only** to subscribed GUI connections holding an active attachment lease for that session.
3. **Restricted Extension MCP Transport (`src/mms/integrations/mcp/extensionTransport.ts`):**
   - `source: 'extension'` servers NEVER go through `McpManager`'s generic ambient env/secret expansion (`resolveEnvValue` in `src/mms/integrations/secrets.ts:57-72`).
   - Instead, `resolveExtensionServerEnv()` expands **only** `${extensionRoot}` and `${secret:<declaredSlot>}` (reading exclusively from `ext.<extensionId>.<slotKey>` in the profile secret store). Unrecognized `${...}`, `$VAR`, `%VAR%` are passed literally (never read from `process.env`).
   - Child stdio processes launch with a minimal scrubbed base env (`PATH`, `HOME`/`USERPROFILE`, `TEMP`/`TMP`, `SYSTEMROOT` on Windows; stripping `NODE_OPTIONS`, `LD_PRELOAD`, `DYLD_*`, and all Mousse/provider env vars).
   - Remote HTTP/SSE servers enforce `https://` + manifest-declared `network:<host>` on both initial URL and any redirect target.

### 5.2 Extension Skills Provenance (`SkillsRegistry`)

- Add `'extension'` to `SkillSource` and `McpConfigSource` in `src/shared/integrations.ts` (updating all exhaustive source maps).
- `SkillsRegistry` accepts an extension skill provider injected from `ExtensionIntegrationBridge`, yielding descriptors directly from each active extension's verified `blobs/<sha256>/` directory with stable extension-qualified IDs `ext:<extensionId>:<skillId>`.
- Avoids `SkillsRegistry`'s profile-root managed path check (`SkillsRegistry.ts:296-307`) and never mirrors extension enablement into ordinary `integrations/state/skills.json`.
- `skill_load` re-verifies extension active generation, thread mute / Bot grant, and blob digest before returning skill content.

### 5.3 Strict Opt-In Bot Authority (Single Owner: `BotStore` / `BotManifest`)

- **`BotManifest` (`src/shared/bots/personal/definition.ts`, `manifest.ts`):**
  - Add optional `extensions?: string[]` (sorted unique extension IDs).
  - `canonicalManifest()` omits `extensions` when absent/empty so all pre-existing approved `botManifestDigest` hashes remain unchanged.
  - Carry `extensions` through `addedPermissions()`, `intersectManifest()`, `compileBotGrant()`, and `BotThreadSpec.narrow`.
  - When the owner toggles an extension ON for a Bot in the UI, Mousse updates the Bot definition & approves the updated grant atomically (owner-initiated action); toggling OFF writes to `BotStore.disabledPermissions()` (or removes from `extensions`) and takes effect **immediately on the very next tool/skill call mid-turn**.
- **Closing all 3 default-on bypasses:**
  1. **Skills:** `OrchestratorService.ts` (`prepareSkills`), `BotEngine.ts` (`allSkills`), and `botAuthority.ts` explicitly exclude `source: 'extension'` skills from `allSkills` expansion, adding them back **only** when `extensionId` is in the Bot's compiled active extensions set.
  2. **MCP:** `BotEngine.withDefaults()` excludes `source: 'extension'` servers from default-on MCP grants. `BotMcp.servers(botId?)` and `BotMcp.offered(botId?)` take `botId` and return extension servers **only** for connected, enabled extensions, rechecking connection liveness inside `assertDispatchActive`.
  3. **Bot-launched threads & subagents:** Resolve owning bot via `ownBotOf()` in `EffectiveIntegrationResolver`, `RelayCatalog`, `prepareSkills`, and `extension_panel_*` tools so threads or subagents launched by an unconnected Bot never inherit Thread-default extensions.

### 5.4 Panel Sessions, Leases & Agent Summoning (`ExtensionPanelSessionService` + `appTools/extensions.ts`)

- **Composite Session Key vs. Attachment Principal:**
  - Durable session identity: `{ profileId, extensionId, panelId, scopeKind: 'thread' | 'bot' | 'profile', scopeId }`.
  - Attachment lease (minted per mounted GUI view): `{ leaseId, sessionKey, generation, ownerKind: 'thread' | 'bot', ownerId, windowId, bindingEpoch, grantEpoch }`.
  - Even for a `scope: 'profile'` shared session, each mounted view keeps its own attachment principal so `requestConversationInput` routes to the exact Thread/Bot composer and `invokeTool` runs under that owner's exact authority.
- **Owner-Aware Panel `invokeTool` Fence:**
  - When a guest panel calls `window.mousseExtension.invokeTool(serverId, toolName, args)`, MMS validates the live `leaseId` (matching `generation`, `bindingEpoch`, `grantEpoch`), verifies `serverId` belongs to `extensionId`, enforces the **exact same permission & Bot pair-level dispatch fence** as agent calls (`BotMcp` / `RelayHandler`, respecting `Blocked` and `Asks first`), and requires a main-verified user-gesture flag for mutating/non-read-only calls.
- **MMS-Owned Open Panel State & Agent Tools (`src/mms/run/mcp/appTools/extensions.ts`):**
  - Register `'extensions'` in `APP_TOOL_FAMILIES` (`src/mms/run/mcp/appTools/index.ts`), update `tests/run/__snapshots__/toolAuthorityParity.json` and `src/shared/bots/personal/catalogue.ts`.
  - Both tools return `unavailable` for turns with zero eligible summonable panels.
  - **`extension_panel_list({ cursor?, extensionId?, includeSchema? })`:** Compact paginated list of eligible summonable panels; full `summonPayloadSchema` returned when `includeSchema: true` or filtered to a specific extension.
  - **`extension_panel_open({ extensionId, panelId, payload?, focus? })`:**
    1. Derives `(profileId, threadId, botId)` strictly from authenticated turn credentials (`ownBotOf`).
    2. Verifies active generation, Thread/Bot eligibility, `agent:summon-panel` permission, `summonable: true`, and validates `payload` (≤ 64 KiB) against `summonPayloadSchema` with `ajv`.
    3. Records/updates `{ open: true, lastFocusedAt, initialPayload }` in `ExtensionPanelSessionService`.
    4. Delivers `extension.panelCommand` to the qualifying bound `GuiMmsController` (checking binding epoch). Returns `{ sessionKey, shown: true }` when a bound GUI acknowledged attachment, or `{ sessionKey, shown: false, pending: true }` when headless/detached (rehydrated automatically when a window binds).
    5. Inactive threads/bots attach quietly in the background without switching the user's active conversation.
- **Cleanup on deletion:** Deleting a thread or removing a bot deletes its corresponding `sessions/` files and revokes any live leases.

### 5.5 Electron Guest Runtime & MMS-Proxied Media Broker (`src/main/extensions/`)

- **Single scheme registration:** Extend the existing `protocol.registerSchemesAsPrivileged([...])` call in `src/main/index.ts:178` to include `mousse-ext` and `mousse-ext-media` with `{ standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true }`.
- **Bounded Slot Partition Pool (`ExtensionPanelRuntimeManager`):**
  - Reuses a bounded pool of **4 ephemeral slot partitions per window** (mirroring `AppletRuntimeManager`'s partition reuse so Electron never leaks sessions).
  - Eviction policy when all 4 slots are in use: evict hidden non-`keepAlive` guest first → hidden oldest `keepAlive` guest (never evicting the currently visible guest; remounting restores canonical state from MMS snapshot without replaying stale IPC).
  - Serialized revoke → clear session storage/cache → rebind on slot reuse.
- **Full Default-Deny Guest Policy (before navigation):**
  - `will-attach-webview` in `src/main/index.ts` routes `mousse-ext://` to `ExtensionPanelRuntimeManager` **before** Browser webview handling and **forbids fallback to the Browser branch** if lease validation fails.
  - Verifies `(webContentsId, partition, mainFrame, window, bindingEpoch)` against an active single-use MMS lease.
  - Installs `webRequest.onBeforeRequest` allowlist permitting **only** `mousse-ext://<leaseToken>/*`, `mousse-ext-media://<leaseToken>/*`, and explicitly granted `https://<connectHost>/*`.
  - Denies all `setPermissionRequestHandler`, `setPermissionCheckHandler`, device/USB/HID/serial handlers, `setWindowOpenHandler`, `will-navigate`, and `will-download`.
  - Serves the page with a `Connection-Allowlist` header that names the declared hosts, and nothing else.
  - Dynamic strict CSP:
    - Base: `default-src 'none'; script-src 'self'${wasm ? " 'wasm-unsafe-eval'" : ''}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:${media ? ' mousse-ext-media:' : ''}; font-src 'self'; frame-src 'none';`
    - Optional: `media-src 'self' blob: mousse-ext-media:;` (when `sidePanel:media`), `worker-src 'self' blob:;` (when `capabilities.workers`), `connect-src https://<host>...;` (only declared `connectHosts`).
- **MMS-Proxied Package & Media Streaming (`ExtensionMediaBroker`):**
  - Electron holds **no authoritative path table**; both `mousse-ext://` (package static files) and `mousse-ext-media://` (HTTP `GET`/`HEAD` `206`/`416` byte-range streams for `video/*`, `audio/*`, `image/*`) pull bounded chunks from MMS (`extensions.readPackageAsset` and `extensions.readMediaPiece`) using the active `leaseId` + `assetToken`.
  - MMS pins each media lease to an opened regular file generation (`dev`/`ino`/`mtime`/`size` checked on every read) and tracks active stream controllers so revoking a lease **aborts in-flight reads and HTTP responses immediately**.
  - **User Media File Picker (`media.pickFiles`):** Panel calls `window.mousseExtension.media.pickFiles({ accept, multiple })` (requires recent user gesture verified in main) → Electron main opens native `dialog.showOpenDialog` → MMS registers the user-chosen file(s) as revocable session-scoped media leases and returns `{ assetId, name, mimeType, size, url }`.
  - **Remote-computer threads (v1):** If a thread lives on another computer, its extension panel placeholder displays *"Extension panels run on the thread's computer"* until remote asset streaming is added in v2.
- **Dedicated Guest Preload (`src/preload/extensionPanelGuest.ts`):**
  - Registered explicitly as a preload entry in `electron.vite.config.ts`!
  - Exposes ONLY frozen `window.mousseExtension` via `contextBridge`: `appearance`, `icons`, `session`, `state` (`getState`/`setState`), `events` (`onEvent`/`onSnapshot`), `invokeTool`, `media` (`resolveUrl`/`pickFiles`), and `conversation` (`requestConversationInput`). Zero `window.mousse`, zero Node, zero raw `ipcRenderer`.

---

## 6. End-to-End Walkthrough: Agentic Video Editor Stress Test

```mermaid
sequenceDiagram
  participant User
  participant Chat as Thread or Video Editor Bot
  participant MMS as MMS Daemon (McpManager + PanelSessionSvc)
  participant Engine as Bundled Native MCP Engine (Closed-Source Binary)
  participant Panel as Side Panel (<webview> mousse-ext://)
  participant Media as ExtensionMediaProxy (mousse-ext-media://)

  User->>Panel: Clicks "Import clip" → media.pickFiles({ accept: ["video/*"] })
  Panel->>MMS: Electron OS dialog → MMS mints revocable media lease (asset_1)
  Panel->>Media: GET mousse-ext-media://<lease>/asset_1 (Range: bytes=0-65535)
  Media->>MMS: extensions.readMediaPiece(lease, asset_1, 0, 65536)
  MMS-->>Panel: 206 Partial Content (seekable 60fps MP4 preview)

  User->>Chat: "Cut the silence at 0:14–0:17 and add captions"
  Chat->>MMS: extension_panel_open("acme-video.studio", "editor", { seekSeconds: 14 })
  MMS->>Panel: Open/focus thread-or-bot-scoped tab (quiet if inactive)
  Chat->>MMS: MCP tool acme_trim_clip(start=14, end=17) + _meta["mousse/session"]
  MMS->>Engine: Forward call with verified sessionKey + workspaceRoot
  Engine->>MMS: notifications/mousse/panelEvent { sessionKey, event: "timeline.patched", snapshot }
  MMS->>Panel: Push extension.panelEvent (seq=4, live mid-turn)
  Panel->>Panel: Update timeline + seek preview to 14.0s immediately

  User->>Panel: Scrubs to 0:22.5, clicks "Ask agent about this cut"
  Panel->>MMS: invokeTool("video-engine", "set_selection", { time: 22.5 }) (user-gesture verified)
  Panel->>Chat: requestConversationInput("Smooth the transition at 0:22.5")
```

- **Concurrent sessions:** Thread A and Thread B (or Bot A and Bot B) have distinct `sessionKey`s and distinct attachment leases; `_meta["mousse/session"]` guarantees every MCP edit updates only its own timeline and panel.

---

## 7. UI Design Specification (Aligned with `moostack/skills/mousse-ui/SKILL.md`)

Built strictly on Mousse's shared primitives (`SettingsGroup`, `SettingsRow`, `Segmented`, `Switch`, `SettingsSearch`, `ui/Select`, `ui/Modal`), Hugeicons (14px controls / 15px headings), `--ui-specular` / `--ui-sheen` surfaces, ~720px single readable column, neutral buttons (`.settings-btn`), and zero nested containers.

1. **Left Navigation Rail (`NavigationRail.tsx`, `railPages.ts`, `appStore.ts`):**
   - Extend `RailPage` with `'extensions'` and add `extensionsOpen` + `setExtensionsOpen` to `appStore.ts` (mutually exclusive with `scheduledOpen`, `usageOpen`, `settingsOpen`; included in `sidebarProfileShown` and `escapeLeavesRailPage`).
   - Add **Extensions** rail item in the top group after **Automations** (`data-mousse="rail-item" data-mousse-item="extensions"`), with a small amber dot only when an extension has `update-pending-approval`.
2. **Extensions Page (`ExtensionsPage.tsx` + `ExtensionDetailView.tsx`):**
   - Header: `"Extensions"`, `Segmented` (`Installed` | `Marketplace` — defaults to `Installed` when ≥1 installed, else `Marketplace`), `SettingsSearch`, and a neutral `…` menu for **"Install local package…"** and **"Manage registries…"**.
   - **Installed:** One `SettingsGroup` listing icon, name, one status line (what is missing, its accounts, or what is wrong; else its summary), the faces of the bots that can use it, a gear, a `…` menu and its `Switch`. The gear or a row click opens the **Detail view**:
     - **Header:** Icon, name, "Made by" line with a check for Mousse's own or its trust tier, a `…` menu (`Update to` / `Go back to` / `Uninstall`) and its `Switch`.
     - **Set up:** until its required settings have a value, one card with the next step in place of the sections below.
     - **Accounts:** the connected accounts of a `kind: 'accounts'` setting.
     - **Who can use it:** the bots that have it, each with a `Switch`, + to add another (backed directly by `BotStore` / `BotManifest.extensions` — no duplicate state), and `Threads` (`All threads` | `Per project only` | `Off`).
     - **Settings:** Auto-rendered `SettingsRow` controls from `contributes.settings` (non-secret values in `settings/<id>.json`, `kind: 'secret'` stored in `ext.<id>.<key>`).
     - **Details** (folded): what it does on this computer in plain words, its exact commands behind "Show the command", and its version.
   - **Marketplace:** Search + category pills, `SettingsGroup` rows with trust badge + `Install` button opening a compact `ui/Modal` permission review sheet (listing effective authority & explicit local-executable warning).
3. **Threads (`MainViewTabs`, `MainViewPanel`, `surfaces.ts`, `threadPanels.ts`):**
   - Add `'extensionPanel'` to `MainView` with active tab keyed by `extensionPanelKey` (`<extensionId>:<panelId>`) stored in `threadPanels.ts` + reconciled against MMS open panel sessions.
   - `MainViewTabs` `+` picker shows enabled extension side panels under an **Extensions** group.
   - `MainViewPanel` renders `ExtensionPanelView` inside `KeepMounted` (bounded by the 4-slot guest pool).
4. **Bots (`NewBotDialog`, `BotAboutPanel`, `BotSidePanel`):**
   - `NewBotDialog`: compact optional **Extensions** chip row (shown only when ≥1 extension is installed).
   - `BotAboutPanel → Can use`: dedicated **Extensions** section above generic MCP/Skills — one grouped row per installed extension (`Switch` + expandable disclosure of bundled MCP tools with `Asks first`/`Always`/`Blocked` control, skills, and side panel).
   - `BotSidePanel`: mounts the shared `ExtensionPanelView` and lists connected Bot extension panels in its `+` picker, storing open tabs per `botId` reconciled against MMS open sessions (so summons to an inactive Bot persist when opened).
5. **Settings → Agents → Skills & MCP (`IntegrationsWorkspace.tsx`):**
   - Lists only the skills and MCP servers people added themselves. Those with `source: 'extension'` are left out: the Extensions page is their one place.

---

## 8. Implementation Slice Plan (Verified Ownership & Build Wiring)

Every slice owns disjoint files, passes `--typecheck` and named `.test.ts` Vitest tests (`vitest.config.ts` matches `tests/**/*.test.ts`), and merges cleanly on its own.

### Slice 1 — Shared Contracts, Manifest & Effective Authority Validator, SDK Types, Protocol & Integration Unions (Foundation)
- **Goal:** Define all shared extension types, Ajv manifest/catalog validators, `EffectiveAuthority` derivation & diffing, Windows-safe path/archive rules, SDK panel types (`src/shared/extensions/sdk.ts`), `ProfilePaths.extensionsDir`, `SkillSource`/`McpConfigSource` `'extension'` union members, and MMS protocol event/command types. Safe to merge unused.
- **Depends on:** None
- **Owned files:**
  - `src/shared/extensions/types.ts`
  - `src/shared/extensions/manifest.ts`
  - `src/shared/extensions/pathSafety.ts`
  - `src/shared/extensions/sdk.ts`
  - `src/shared/extensions/index.ts` (strictly browser-safe — NO `node:crypto`)
  - `src/shared/integrations.ts` (add `'extension'` to `SkillSource` & `McpConfigSource` and update exhaustive source maps)
  - `src/mms/profiles/paths.ts` (add `extensionsDir` to `ProfilePaths`)
  - `src/mms/protocol/types.ts` (add `extensions.changed`, `extension.panelCommand`, `extension.panelEvent` to protocol event unions)
  - `tests/extensions/manifestAndSafety.test.ts`
- **Verification:** `node scripts/verify.mjs tests/extensions/manifestAndSafety.test.ts --typecheck all`

### Slice 2 — MMS Core: Ed25519 Trust, Catalog, Digest-Blob Installer, Generation FSM, State Store & Integration Bridge
- **Goal:** Implement `trust.ts` (detached Ed25519 verification, monotonic version, expiry, revocations), `ExtensionStateStore`, `ExtensionCatalogService`, `ExtensionInstallerService` (HTTPS + SHA-256 + Windows-safe ZIP/folder sideload + per-profile `blobs/<sha256>` + generation state machine + deferred GC), `ExtensionIntegrationBridge` (Skills provenance `ext:<id>:<skill>` + restricted MCP env/secret/egress transport), and wire into `MmsProfileServices` + `MousseMainService` + `registerMethods.ts`.
- **Depends on:** Slice 1
- **Owned files:**
  - `src/mms/extensions/trust.ts`
  - `src/mms/extensions/ExtensionStateStore.ts`
  - `src/mms/extensions/ExtensionCatalogService.ts`
  - `src/mms/extensions/ExtensionInstallerService.ts`
  - `src/mms/extensions/ExtensionIntegrationBridge.ts`
  - `src/mms/extensions/registerMethods.ts`
  - `src/mms/integrations/mcp/extensionTransport.ts`
  - `src/mms/integrations/skills/SkillsRegistry.ts`
  - `src/mms/integrations/mcp/McpRegistry.ts`
  - `src/mms/integrations/mcp/McpManager.ts` (restricted transport dispatch for `source: 'extension'`)
  - `src/mms/integrations/catalog/EffectiveIntegrationResolver.ts`
  - `src/mms/MmsProfileServices.ts` & `src/mms/MousseMainService.ts`
  - `tests/extensions/trustAndInstaller.test.ts`, `tests/extensions/integrationBridge.test.ts`
- **Verification:** `node scripts/verify.mjs tests/extensions/trustAndInstaller.test.ts tests/extensions/integrationBridge.test.ts --typecheck all`

### Slice 3 — Opt-In Bot Extension Authority & Lineage Isolation (Dedicated Security Slice — Parallel with Slices 4 & 5)
- **Goal:** Add `extensions?: string[]` to `BotManifest` (omitted when empty to preserve existing digests), carry it through `canonicalManifest`, `addedPermissions`, `intersectManifest`, `compileBotGrant`, and `BotThreadSpec.narrow`, exclude `source: 'extension'` from `allSkills` and `BotEngine.withDefaults()`, pass `botId` into `BotMcp.servers()`/`offered()`, and enforce `ownBotOf()` lineage isolation so unconnected Bots and their threads never access extension tools or skills.
- **Depends on:** Slice 2
- **Owned files:**
  - `src/shared/bots/personal/definition.ts`
  - `src/shared/bots/personal/manifest.ts`
  - `src/mms/bots/grants/compile.ts`
  - `src/mms/bots/store/BotStore.ts`
  - `src/mms/bots/mcp/BotMcp.ts`
  - `src/mms/bots/activation/BotEngine.ts`
  - `src/mms/bots/authority/botAuthority.ts`
  - `src/mms/orchestrator/OrchestratorService.ts` (exclude `source: 'extension'` from `allSkills` unless connected)
  - `tests/extensions/botExtensionIsolation.test.ts`
- **Verification:** `node scripts/verify.mjs tests/extensions/botExtensionIsolation.test.ts --typecheck all`

### Slice 4 — MMS Panel Sessions, MCP `_meta` Session Routing, Live `panelEvent` Bus, Revocable Media Leases & Agent Summon Tools (Parallel with Slices 3 & 5)
- **Goal:** Implement `ExtensionPanelSessionService` (Windows-safe session files, open-tab registry, sequenced `extension.panelEvent` with replay ring, revocable file-generation media leases with in-flight read abort, owner-aware panel `invokeTool` fence), wire `_meta["mousse/session"]` + `notifications/mousse/panelEvent` in MCP transport, and add first-party daemon tools `extension_panel_list` and `extension_panel_open` (+ parity snapshot & bot catalogue).
- **Depends on:** Slice 2
- **Owned files:**
  - `src/mms/extensions/ExtensionPanelSessionService.ts`
  - `src/mms/extensions/ExtensionMediaLeaseStore.ts`
  - `src/mms/run/mcp/appTools/extensions.ts`
  - `src/mms/run/mcp/appTools/index.ts`
  - `src/mms/run/mcp/appTools/host.ts`
  - `src/shared/bots/personal/catalogue.ts`
  - `tests/run/__snapshots__/toolAuthorityParity.json`
  - `tests/extensions/panelSessionsAndSummon.test.ts`
- **Verification:** `node scripts/verify.mjs tests/extensions/panelSessionsAndSummon.test.ts tests/run/toolAuthorityParity.test.ts --typecheck all`

### Slice 5 — Electron Main & Preload: Bounded Guest Slot Pool (`mousse-ext://`), MMS-Proxied Media Broker (`mousse-ext-media://`), File Picker & IPC (Parallel with Slices 3 & 4)
- **Goal:** Build `ExtensionPanelRuntimeManager` (4-slot partition pool, full default-deny `will-attach-webview` / `webRequest` / WebRTC / permissions / navigation guards, dynamic CSP), `ExtensionMediaProxy` (stateless HTTP 206 Range proxy over MMS media leases + native `pickFiles` dialog), `src/preload/extensionPanelGuest.ts` (added to `electron.vite.config.ts`), `window.mousse.extensions` in `src/preload/index.ts` + `api.d.ts`, scheme registration in `src/main/index.ts`, and event/command forwarding in `GuiMmsController.ts` + `protocolEventBridge.ts`.
- **Depends on:** Slice 1 (consumes daemon RPC names defined in Slice 1/2)
- **Owned files:**
  - `electron.vite.config.ts` (emit `extensionPanelGuest` preload)
  - `src/preload/extensionPanelGuest.ts`
  - `src/preload/index.ts` & `src/preload/api.d.ts`
  - `src/main/extensions/ExtensionPanelRuntimeManager.ts`
  - `src/main/extensions/ExtensionMediaProxy.ts`
  - `src/main/extensions/registerExtensionIpc.ts`
  - `src/main/index.ts`
  - `src/main/mms/GuiMmsController.ts` & `src/main/mms/protocolEventBridge.ts`
  - `tests/extensions/panelRuntimeSecurity.test.ts`
- **Verification:** `node scripts/verify.mjs tests/extensions/panelRuntimeSecurity.test.ts --typecheck all`

### Slice 6 — Renderer UI: Navigation Rail, Extensions Marketplace & Installed Manager + Attribution
- **Goal:** Add `'extensions'` to `RailPage` / `appStore.ts` / `NavigationRail.tsx`, build `ExtensionsPage`, `ExtensionDetailView` (with Threads + Bots Connections, Settings, Permissions), `ExtensionInstallModal`, `ExtensionRegistriesModal`, and `From <Extension>` attribution in `IntegrationsWorkspace`.
- **Depends on:** Slices 2, 3 & 5
- **Owned files:**
  - `src/renderer/lib/railPages.ts`
  - `src/renderer/stores/appStore.ts`
  - `src/renderer/stores/extensionsStore.ts`
  - `src/renderer/components/NavigationRail.tsx`
  - `src/renderer/App.tsx`
  - `src/renderer/components/extensions/ExtensionsPage.tsx`
  - `src/renderer/components/extensions/ExtensionDetailView.tsx`
  - `src/renderer/components/extensions/ExtensionInstallModal.tsx`
  - `src/renderer/components/extensions/ExtensionRegistriesModal.tsx`
  - `src/renderer/components/integrations/IntegrationsWorkspace.tsx`
  - `tests/renderer/extensionsPage.test.ts`
- **Verification:** `node scripts/verify.mjs tests/renderer/extensionsPage.test.ts --typecheck web`

### Slice 7 — Renderer Host Adapters: Thread & Bot Side Panels + Bot Extension Controls
- **Goal:** Add `'extensionPanel'` to `MainView` with multi-panel instance key selection in `surfaces.ts` + `threadPanels.ts`, build shared `ExtensionPanelView` (keep-alive + reconnect snapshot + live events + appearance sync), wire into `MainViewTabs`/`MainViewPanel` and `BotSidePanel`, and add the grouped Extensions controls to `BotAboutPanel` (`Can use`) and `NewBotDialog`.
- **Depends on:** Slices 3, 4, 5 & 6
- **Owned files:**
  - `src/shared/types.ts`
  - `src/renderer/lib/surfaces.ts`
  - `src/renderer/stores/threadPanels.ts`
  - `src/renderer/components/extensions/ExtensionPanelView.tsx`
  - `src/renderer/components/MainViewTabs.tsx` & `src/renderer/components/MainViewPanel.tsx`
  - `src/renderer/components/bots/BotSidePanel.tsx`
  - `src/renderer/components/bots/BotAboutPanel.tsx`
  - `src/renderer/components/bots/NewBotDialog.tsx`
  - `tests/renderer/extensionPanelHosts.test.ts`
- **Verification:** `node scripts/verify.mjs tests/renderer/extensionPanelHosts.test.ts --typecheck all`

### Slice 8 — End-to-End Verification, Reference Video-Editor-Style Sample & Author Guide
- **Goal:** Prove the full loop with a packaged test extension (skill + stdio MCP server + live `panelEvent` push + seekable media stream + two isolated concurrent sessions across a Thread and a Bot), add `tests/test-lanes.json` entries for process tests, and write `docs/extensions-author-guide.md` + `scripts/build-extension-registry.mjs` reference CI script.
- **Depends on:** Slices 1–7
- **Owned files:**
  - `docs/extensions-author-guide.md`
  - `scripts/build-extension-registry.mjs`
  - `tests/extensions/endToEndExtensionFlow.test.ts`
  - `tests/test-lanes.json`
- **Verification:** `node scripts/verify.mjs tests/extensions/manifestAndSafety.test.ts tests/extensions/trustAndInstaller.test.ts tests/extensions/integrationBridge.test.ts tests/extensions/botExtensionIsolation.test.ts tests/extensions/panelSessionsAndSummon.test.ts tests/extensions/panelRuntimeSecurity.test.ts tests/extensions/endToEndExtensionFlow.test.ts tests/renderer/extensionsPage.test.ts tests/renderer/extensionPanelHosts.test.ts --typecheck all`

---

## 9. Council Review Record

Two independent reviewers (Reviewer 1 and Reviewer 2, high effort, distinct model families) reviewed Round 1 against `origin/master` @ `6340c56cb`.

| Round | Reviewer | Verdict | Findings Fixed | Declined / Deferred |
|---|---|---|---|---|
| 1 | Reviewer 1 | `CHANGES REQUESTED` | 4 blockers, 10 shoulds, 9 notes addressed in plan | 1 note (v2 remote streaming for cross-computer panels noted as explicit v1 placeholder) |
| 1 | Reviewer 2 | `CHANGES REQUESTED` | 15 blockers, 7 shoulds addressed in plan | None (all blockers & shoulds resolved structurally) |

**Key structural upgrades from council review:**
1. **Single honest backend model (C1-1, C1-3, C2-1, C2-4):** Dropped the separate Node Extension Host in v1; made the extension's MCP server the sole backend authority with MMS-injected `_meta["mousse/session"]` and `notifications/mousse/panelEvent`, and labeled local executables honestly without false OS-sandbox claims.
2. **True opt-in Bot isolation & single owner (C1-2, C2-2, C2-3):** Made `BotStore` / `BotManifest.extensions` the sole owner, excluded `source: 'extension'` from `allSkills` and `BotEngine.withDefaults()`, passed `botId` into `BotMcp`, and enforced `ownBotOf()` lineage isolation in its own Slice 3.
3. **Content-addressed per-profile digest blobs & generation FSM (C1-12, C2-6, C2-12):** Moved blobs to per-profile `blobs/<sha256>/` with serialized generation fencing, Windows process-exit teardown ordering, and deferred GC.
4. **Exact Ed25519 signature envelope & Effective Authority diff (C1-10, C1-19, C2-7, C2-8):** Replaced ambiguous minisign/raw-Ed25519 mix with exact detached Ed25519 (`registry.sig.json`), required pinned keys for remote registries, and gated updates on normalized `EffectiveAuthority` diff.
5. **Scoped extension secrets & restricted MCP transport (C1-5, C2-9):** Namespaced secrets under `ext.<id>.<slot>` and added dedicated `extensionTransport.ts` scrubbing ambient env and enforcing HTTPS/host egress.
6. **Default-deny guest security, bounded slot pool, MMS-proxied revocable media leases & file picker (C1-6, C1-7, C1-8, C1-9, C1-13, C2-10, C2-11, C2-13, C2-18, C2-19):** Added 4-slot partition pool, `webRequest` + WebRTC + popup/navigation denial, MMS-owned streaming media leases with in-flight read abort, `media.pickFiles()`, and Windows-safe session paths.
7. **Build, test & slice hygiene (C1-4, C1-11, C1-24, C2-15, C2-17, C2-20, C2-21):** Moved `trust.ts` out of `src/shared/`, switched renderer tests to `.test.ts`, added `electron.vite.config.ts` / `api.d.ts` / `MmsProfileServices.ts` / `MousseMainService.ts` / `protocol/types.ts` / `toolAuthorityParity.json` / `test-lanes.json` to explicit slice owners, and corrected parallel dependency ordering.
