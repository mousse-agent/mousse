/**
 * MMS-owned extension panel sessions (design §5.1, §5.4): durable per-scope state, open tabs, single-use attachment
 * leases for mounted views, the sequenced `extension.panelEvent` bus with a bounded replay ring, package reads for the
 * guest, owner-aware tool calls from a panel, and teardown when an extension's generation ends.
 *
 * Identity: a session is `(profileId, extensionId, panelId, scopeKind, scopeId)`; its file lives at the Windows-safe
 * `sessions/<extHex>/<panelHex>/<scopeKind>-<scopeIdHex>.json` (`safeSessionStoragePath`). The wire `sessionKey` is an
 * opaque string unique per session within the profile; it is also what the extension's MCP server receives in
 * `_meta["mousse/session"]` and names in `notifications/mousse/panelEvent`.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { safeSessionStoragePath, validateArchiveEntryPath } from '../../shared/extensions/pathSafety'
import type { MousseExtensionSessionInfo, MousseExtensionToolResult } from '../../shared/extensions/sdk'
import {
  EXTENSION_PANEL_EVENT_MAX_BYTES,
  EXTENSION_PANEL_SNAPSHOT_MAX_BYTES,
  EXTENSION_PANEL_SUMMON_PAYLOAD_MAX_BYTES,
  type EffectiveAuthorityPanelCapabilities,
  type ExtensionPanelAttachmentLease,
  type ExtensionPanelCloseResponse,
  type ExtensionPanelCommand,
  type ExtensionPanelEvent,
  type ExtensionPanelOpenRequest,
  type ExtensionPanelOpenResponse,
  type ExtensionPanelOwnerKind,
  type ExtensionPanelScope,
  type ExtensionPanelSessionKey,
  type ExtensionPanelSessionSnapshot,
  type ExtensionSidePanelContribution,
  type InstalledExtensionRecord
} from '../../shared/extensions/types'
import { isRecordRunning } from './ExtensionInstallerService'
import type { ExtensionMediaLeaseStore } from './ExtensionMediaLeaseStore'
import type { TeardownReason } from './ExtensionInstallerService'

/** Events a session keeps for a view that reconnects. */
export const EXTENSION_PANEL_REPLAY_RING_SIZE = 64
/** Fewest milliseconds between two writes of one session's file. */
export const EXTENSION_PANEL_WRITE_INTERVAL_MS = 1000
/** Most events one session accepts per second from its MCP server; the rest are dropped. */
export const EXTENSION_PANEL_EVENTS_PER_SECOND = 120
/** Largest package file a guest may load through one read. */
export const EXTENSION_PANEL_ASSET_MAX_BYTES = 32 * 1024 * 1024

export type ExtensionPanelErrorCode =
  | 'not_installed'
  | 'inactive'
  | 'no_panel'
  | 'not_eligible'
  | 'not_summonable'
  | 'invalid_payload'
  | 'too_large'
  | 'lease_unknown'
  | 'lease_revoked'
  | 'lease_stale'
  | 'not_owner'
  | 'session_unknown'
  | 'asset_rejected'
  | 'unknown_server'
  | 'unknown_tool'
  | 'needs_gesture'
  | 'rate_limited'
  | 'profile_mismatch'
  /** The owner's agent would have to ask first for this tool: a panel click never stands in for that approval. */
  | 'approval_required'
  /** The owner may not run this tool now (blocked for the bot, or a read-only thread mode). */
  | 'forbidden'

export class ExtensionPanelError extends Error {
  constructor(readonly code: ExtensionPanelErrorCode, message: string) {
    super(message)
    this.name = 'ExtensionPanelError'
  }
}

/** Who a mounted view or a summon acts for. */
export interface ExtensionPanelOwner {
  ownerKind: ExtensionPanelOwnerKind
  ownerId: string
}

/** A Mousse window's connection that may receive panel commands and events. */
export interface ExtensionPanelGuiConnection {
  id: string
  emit(type: 'extension.panelCommand' | 'extension.panelEvent', data: unknown): Promise<void>
  /** Aborts when the connection closes or rebinds; its leases end with it. */
  lifetime?: AbortSignal
}

/** What `_meta["mousse/session"]` carries into an extension MCP server's `tools/call`. */
export interface ExtensionMcpSessionMeta {
  extensionId: string
  sessionKey: string
  ownerKind: ExtensionPanelOwnerKind
  ownerId: string
  workspaceRoot?: string
}

/** What a panel's tool call is pinned to: the extension's generation, the server and tool, and a live fence. */
export interface ExtensionPanelDispatch {
  extensionId: string
  generation: number
  serverId: string
  toolName: string
  /** Throws (`lease_stale`, `lease_revoked`, `not_eligible`) once the call may no longer be sent. */
  assertActive(): void
}

/** One of an extension's own tools as MMS knows it. */
export interface ExtensionPanelToolInfo {
  /** The name the MCP manager dispatches by. */
  providerName: string
  /** The server said the tool only reads (`readOnlyHint: true`). Anything else counts as mutating. */
  readOnly: boolean
}

export interface ExtensionPanelSessionServiceOptions {
  profileId: string
  /** `<profile>/extensions/sessions`. */
  sessionsDir: string
  media: ExtensionMediaLeaseStore
  getRecord(extensionId: string): InstalledExtensionRecord | undefined
  isGenerationActive(extensionId: string, generation: number): boolean
  /** `blobs/<sha256>/` of the record's package. */
  blobDir(sha256: string): string
  /** Whether the extension is on for this thread or bot now (thread policy, mutes, `BotManifest.extensions`). */
  isOwnerEligible?(extensionId: string, owner: ExtensionPanelOwner): boolean | Promise<boolean>
  /** The owner's grant epoch: moves when a bot's grant or a thread's extension connection changes. */
  grantEpochOf?(owner: ExtensionPanelOwner): number
  /** The folder an extension server works in for this owner (the thread's project, the bot's files folder). */
  workspaceRootOf?(owner: ExtensionPanelOwner): string | undefined
  describeTool?(extensionId: string, serverId: string, toolName: string): Promise<ExtensionPanelToolInfo | undefined>
  /**
   * Runs a panel's call under its owner's rules (a bot's grant and Asks first, a thread's permission mode). `dispatch`
   * pins it: `assertActive` throws once the lease, the generation or the owner's connection ended, and must be called
   * right before the call is sent.
   */
  callTool?(tool: ExtensionPanelToolInfo, args: Record<string, unknown>, session: ExtensionMcpSessionMeta, owner: ExtensionPanelOwner, dispatch: ExtensionPanelDispatch): Promise<MousseExtensionToolResult>
  /**
   * Whether the extension is on for the owner now, read synchronously (`ExtensionIntegrationBridge.isEnabledForNow`):
   * every lease check and media read asks it, so a disconnect or mute ends a live view at its very next step.
   */
  isOwnerEligibleNow?(extensionId: string, owner: ExtensionPanelOwner): boolean
  /**
   * Which of the extension's accounts the owner may use now (`accountSetKey`): '' for every account. Owners whose sets
   * differ share no session, and a session takes events only from a server that was given its owner's set.
   */
  accountsKeyOf?(extensionId: string, owner: ExtensionPanelOwner): string
  now?: () => number
  writeIntervalMs?: number
  newId?: () => string
}

interface StoredSession extends ExtensionPanelSessionSnapshot {
  /** The guest's own view state (`state.setState`), bounded like a snapshot. */
  viewState?: unknown
}

interface LiveSession {
  data: StoredSession
  ring: ExtensionPanelEvent[]
  file: string
  writeTimer?: ReturnType<typeof setTimeout>
  lastWriteAt: number
  writing?: Promise<void>
  /** Event budget: the second it counts and how many it took. */
  rate: { second: number; count: number }
  deleted?: boolean
}

interface LiveLease extends ExtensionPanelAttachmentLease {
  connectionId: string
  revoked: boolean
}

/** What `attach` returns: what the window mounts the guest with. Matches Slice 5's `ExtensionPanelAttachGrant`. */
export interface ExtensionPanelAttachGrantResult {
  lease: ExtensionPanelAttachmentLease
  entry: string
  capabilities: EffectiveAuthorityPanelCapabilities
  session: MousseExtensionSessionInfo
  viewState?: unknown
  snapshot?: unknown
  seq: number
  /** Events after `sinceSeq` still in the replay ring. */
  replay: ExtensionPanelEvent[]
}

export interface ExtensionPanelAttachRequest extends ExtensionPanelOwner {
  extensionId: string
  panelId: string
  windowId: string
  bindingEpoch: number
  profileId: string
  /** The highest event seq the view already holds; later ones come back in `replay`. */
  sinceSeq?: number
}

/** Bytes of a value as JSON, or Infinity when it is not plain JSON. */
export function jsonBytes(value: unknown): number {
  if (value === undefined) return 0
  try {
    const text = JSON.stringify(value)
    return text === undefined ? Number.POSITIVE_INFINITY : Buffer.byteLength(text, 'utf8')
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

/** The opaque wire key of a session. Extension and panel ids never contain `/`, so the key is unique per session. */
export function panelSessionKeyString(key: Omit<ExtensionPanelSessionKey, 'profileId'>): string {
  return `${key.extensionId}/${key.panelId}/${key.scopeKind}:${key.scopeId}`
}

/** Parses `panelSessionKeyString`; undefined for anything else. */
export function parsePanelSessionKey(sessionKey: string): Omit<ExtensionPanelSessionKey, 'profileId'> | undefined {
  if (typeof sessionKey !== 'string' || sessionKey.length > 1024) return undefined
  const match = /^([^/]+)\/([^/]+)\/(thread|bot|profile):(.+)$/s.exec(sessionKey)
  if (!match) return undefined
  return { extensionId: match[1]!, panelId: match[2]!, scopeKind: match[3] as ExtensionPanelScope, scopeId: match[4]! }
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json',
  map: 'application/json',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  wasm: 'application/wasm',
  txt: 'text/plain; charset=utf-8',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg'
}

function contentTypeOf(path: string): string {
  return MIME_BY_EXTENSION[path.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream'
}

/** A JSON-safe deep copy (drops functions, rejects cycles), so nothing outside can mutate what MMS keeps. */
function plain<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T)
}

export class ExtensionPanelSessionService {
  private readonly options: ExtensionPanelSessionServiceOptions
  private readonly sessions = new Map<string, LiveSession>()
  private readonly loading = new Map<string, Promise<LiveSession | undefined>>()
  private readonly leases = new Map<string, LiveLease>()
  private readonly connections = new Map<string, ExtensionPanelGuiConnection>()
  private readonly now: () => number
  private readonly writeIntervalMs: number
  private readonly newId: () => string
  private disposed = false

  constructor(options: ExtensionPanelSessionServiceOptions) {
    this.options = options
    this.now = options.now ?? Date.now
    this.writeIntervalMs = options.writeIntervalMs ?? EXTENSION_PANEL_WRITE_INTERVAL_MS
    this.newId = options.newId ?? (() => randomUUID())
  }

  get profileId(): string {
    return this.options.profileId
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Records, panels and owners
  // -------------------------------------------------------------------------------------------------------------------

  /** The active record of an extension, or a refusal. */
  activeRecord(extensionId: string): InstalledExtensionRecord {
    const record = this.options.getRecord(extensionId)
    if (!record) throw new ExtensionPanelError('not_installed', `${extensionId} is not installed.`)
    if (!isRecordRunning(record) || !this.options.isGenerationActive(extensionId, record.generation)) {
      throw new ExtensionPanelError('inactive', `${record.manifest.name} is not running.`)
    }
    return record
  }

  /** A side panel the record contributes and the user approved; refuses one that is missing or unapproved. */
  panelOf(record: InstalledExtensionRecord, panelId: string): { panel: ExtensionSidePanelContribution; capabilities: EffectiveAuthorityPanelCapabilities } {
    const panel = record.manifest.contributes?.sidePanels?.find((candidate) => candidate.id === panelId)
    const capabilities = record.approvedAuthority.panelCapabilities.find((candidate) => candidate.panelId === panelId)
    if (!panel || !capabilities || !record.approvedAuthority.permissions.includes('sidePanel')) {
      throw new ExtensionPanelError('no_panel', `${record.manifest.name} has no panel ${panelId}.`)
    }
    return { panel, capabilities }
  }

  async isOwnerEligible(extensionId: string, owner: ExtensionPanelOwner): Promise<boolean> {
    if (this.options.isOwnerEligible) return Boolean(await this.options.isOwnerEligible(extensionId, owner))
    // Strict opt-in: without a policy, only threads, never bots.
    return owner.ownerKind === 'thread'
  }

  private async assertEligible(extensionId: string, owner: ExtensionPanelOwner): Promise<void> {
    if (!(await this.isOwnerEligible(extensionId, owner))) {
      throw new ExtensionPanelError('not_eligible', `${extensionId} is not connected to this ${owner.ownerKind === 'bot' ? 'bot' : 'thread'}.`)
    }
  }

  /** `isOwnerEligibleNow`, failing closed; true when no synchronous policy is wired (the async check still runs). */
  private ownerEligibleNow(extensionId: string, owner: ExtensionPanelOwner): boolean {
    if (!this.options.isOwnerEligibleNow) return true
    try {
      return this.options.isOwnerEligibleNow(extensionId, { ownerKind: owner.ownerKind, ownerId: owner.ownerId })
    } catch {
      return false
    }
  }

  private grantEpochOf(owner: ExtensionPanelOwner): number {
    return this.options.grantEpochOf?.(owner) ?? 0
  }

  private accountsKeyOf(extensionId: string, owner: ExtensionPanelOwner): string {
    return this.options.accountsKeyOf?.(extensionId, { ownerKind: owner.ownerKind, ownerId: owner.ownerId }) ?? ''
  }

  /**
   * The session identity a view of this panel for this owner uses. A profile-wide panel's session is shared only by
   * owners that may use every account; another owner has one of its own.
   */
  sessionKeyFor(extensionId: string, panel: Pick<ExtensionSidePanelContribution, 'id' | 'scope'>, owner: ExtensionPanelOwner): ExtensionPanelSessionKey {
    const profileScoped = panel.scope === 'profile' && this.accountsKeyOf(extensionId, owner) === ''
    return {
      profileId: this.options.profileId,
      extensionId,
      panelId: panel.id,
      scopeKind: profileScoped ? 'profile' : owner.ownerKind,
      scopeId: profileScoped ? this.options.profileId : owner.ownerId
    }
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Durable sessions
  // -------------------------------------------------------------------------------------------------------------------

  private fileOf(key: Omit<ExtensionPanelSessionKey, 'profileId'>): string {
    return join(this.options.sessionsDir, ...safeSessionStoragePath(key.extensionId, key.panelId, key.scopeKind, key.scopeId))
  }

  /** The live session for a key, loaded from disk (or created) on first use. */
  private async session(key: ExtensionPanelSessionKey, create: boolean, generation?: number): Promise<LiveSession | undefined> {
    const sessionKey = panelSessionKeyString(key)
    const live = this.sessions.get(sessionKey)
    if (live) return live
    let pending = this.loading.get(sessionKey)
    if (!pending) {
      pending = (async () => {
        const file = this.fileOf(key)
        let stored: StoredSession | undefined
        try {
          const parsed = JSON.parse(await readFile(file, 'utf8')) as StoredSession
          if (parsed && parsed.sessionKey === sessionKey && typeof parsed.seq === 'number') stored = parsed
        } catch {
          stored = undefined
        }
        return stored ? { data: stored, ring: [], file, lastWriteAt: 0, rate: { second: 0, count: 0 } } : undefined
      })().finally(() => this.loading.delete(sessionKey))
      this.loading.set(sessionKey, pending)
    }
    const loaded = await pending
    const again = this.sessions.get(sessionKey)
    if (again) return again
    if (loaded) {
      this.sessions.set(sessionKey, loaded)
      return loaded
    }
    if (!create) return undefined
    const created: LiveSession = {
      data: { key, sessionKey, generation: generation ?? 0, open: false, seq: 0, updatedAt: new Date(this.now()).toISOString() },
      ring: [],
      file: this.fileOf(key),
      lastWriteAt: 0,
      rate: { second: 0, count: 0 }
    }
    this.sessions.set(sessionKey, created)
    return created
  }

  /** A session by its wire key, from memory or disk. */
  async sessionByKey(sessionKey: string): Promise<ExtensionPanelSessionSnapshot | undefined> {
    const parsed = parsePanelSessionKey(sessionKey)
    if (!parsed) return undefined
    const live = await this.session({ profileId: this.options.profileId, ...parsed }, false).catch(() => undefined)
    return live ? this.publicSnapshot(live) : undefined
  }

  private publicSnapshot(live: LiveSession): ExtensionPanelSessionSnapshot {
    const { viewState: _viewState, ...snapshot } = live.data
    return plain(snapshot)
  }

  /** Writes at most once per interval; the last change always lands. */
  private scheduleWrite(live: LiveSession): void {
    if (this.disposed || live.deleted || live.writeTimer) return
    const wait = Math.max(0, live.lastWriteAt + this.writeIntervalMs - this.now())
    live.writeTimer = setTimeout(() => {
      live.writeTimer = undefined
      void this.writeNow(live)
    }, wait)
    live.writeTimer.unref?.()
  }

  private writeNow(live: LiveSession): Promise<void> {
    const previous = live.writing ?? Promise.resolve()
    const next = previous.then(async () => {
      if (live.deleted) return
      live.lastWriteAt = this.now()
      const text = JSON.stringify(live.data)
      await mkdir(dirname(live.file), { recursive: true })
      const temp = `${live.file}.${process.pid}.${this.newId()}.tmp`
      await writeFile(temp, text, { encoding: 'utf8', mode: 0o600 })
      if (live.deleted) {
        await rm(temp, { force: true })
        return
      }
      await rename(temp, live.file)
    }).catch(() => undefined)
    live.writing = next
    return next
  }

  /** Writes every session with a pending change now (shutdown, tests). */
  async flush(): Promise<void> {
    const pending: Promise<void>[] = []
    for (const live of this.sessions.values()) {
      if (live.writeTimer) {
        clearTimeout(live.writeTimer)
        live.writeTimer = undefined
        pending.push(this.writeNow(live))
      } else if (live.writing) pending.push(live.writing)
    }
    await Promise.all(pending)
  }

  private touch(live: LiveSession): void {
    live.data.updatedAt = new Date(this.now()).toISOString()
    this.scheduleWrite(live)
  }

  /**
   * Sessions of an owner (or all) a window should show: open ones, from memory and disk, newest focus first. A window
   * that bound after an agent's summon rehydrates its pending panels from this.
   */
  async listSessions(owner?: ExtensionPanelOwner): Promise<ExtensionPanelSessionSnapshot[]> {
    const found = new Map<string, ExtensionPanelSessionSnapshot>()
    const ownerFile = owner ? safeSessionStoragePath('x', 'x', owner.ownerKind, owner.ownerId)[2] : undefined
    for (const extHex of await readdir(this.options.sessionsDir).catch(() => [] as string[])) {
      const extDir = join(this.options.sessionsDir, extHex)
      for (const panelHex of await readdir(extDir).catch(() => [] as string[])) {
        const panelDir = join(extDir, panelHex)
        for (const name of await readdir(panelDir).catch(() => [] as string[])) {
          if (!name.endsWith('.json')) continue
          if (ownerFile && name !== ownerFile && !name.startsWith('profile-')) continue
          try {
            const stored = JSON.parse(await readFile(join(panelDir, name), 'utf8')) as StoredSession
            if (stored?.sessionKey && !this.sessions.has(stored.sessionKey)) found.set(stored.sessionKey, this.strip(stored))
          } catch {
            /* A torn or foreign file: skipped. */
          }
        }
      }
    }
    for (const live of this.sessions.values()) if (!live.deleted) found.set(live.data.sessionKey, this.publicSnapshot(live))
    return [...found.values()]
      .filter((snapshot) => snapshot.open)
      .filter((snapshot) => !owner || (snapshot.key.scopeKind === 'profile' && this.accountsKeyOf(snapshot.key.extensionId, owner) === '') || (snapshot.key.scopeKind === owner.ownerKind && snapshot.key.scopeId === owner.ownerId))
      .filter((snapshot) => {
        const record = this.options.getRecord(snapshot.key.extensionId)
        return Boolean(record && isRecordRunning(record))
      })
      .sort((a, b) => (b.lastFocusedAt ?? '').localeCompare(a.lastFocusedAt ?? ''))
  }

  private strip(stored: StoredSession): ExtensionPanelSessionSnapshot {
    const { viewState: _viewState, ...snapshot } = stored
    return snapshot
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Windows
  // -------------------------------------------------------------------------------------------------------------------

  /** Remembers a Mousse window's connection as one that shows panels, until it closes or rebinds. */
  noteConnection(connection: ExtensionPanelGuiConnection): void {
    if (this.disposed || connection.lifetime?.aborted) return
    const known = this.connections.get(connection.id)
    if (known) return
    this.connections.set(connection.id, connection)
    connection.lifetime?.addEventListener('abort', () => this.dropConnection(connection.id), { once: true })
  }

  /** A window went away: its leases end, their media reads too. */
  dropConnection(connectionId: string): void {
    this.connections.delete(connectionId)
    for (const lease of this.leases.values()) if (lease.connectionId === connectionId) this.revokeLease(lease.leaseId)
  }

  private async emitTo(connection: ExtensionPanelGuiConnection, type: 'extension.panelCommand' | 'extension.panelEvent', data: unknown): Promise<boolean> {
    if (connection.lifetime?.aborted) {
      this.dropConnection(connection.id)
      return false
    }
    try {
      await connection.emit(type, data)
      return true
    } catch {
      return false
    }
  }

  private async broadcastCommand(command: ExtensionPanelCommand, only?: (connection: ExtensionPanelGuiConnection) => boolean): Promise<number> {
    const targets = [...this.connections.values()].filter((connection) => !only || only(connection))
    const results = await Promise.all(targets.map((connection) => this.emitTo(connection, 'extension.panelCommand', command)))
    return results.filter(Boolean).length
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Open and close
  // -------------------------------------------------------------------------------------------------------------------

  /**
   * Records that a panel is open for an owner and tells the windows. `shown` when a bound window took the command;
   * otherwise `pending`, and the first window to bind finds it in `listSessions`. `focus: false` attaches quietly,
   * without switching the person's conversation.
   */
  async openPanel(owner: ExtensionPanelOwner, request: Omit<ExtensionPanelOpenRequest, keyof ExtensionPanelOwner>): Promise<ExtensionPanelOpenResponse> {
    const record = this.activeRecord(request.extensionId)
    const { panel } = this.panelOf(record, request.panelId)
    await this.assertEligible(record.extensionId, owner)
    if (request.payload !== undefined && jsonBytes(request.payload) > EXTENSION_PANEL_SUMMON_PAYLOAD_MAX_BYTES) {
      throw new ExtensionPanelError('too_large', 'The panel payload is too large.')
    }
    const focus = request.focus !== false
    const key = this.sessionKeyFor(record.extensionId, panel, owner)
    const live = (await this.session(key, true, record.generation))!
    live.data.open = true
    live.data.generation = record.generation
    if (focus) live.data.lastFocusedAt = new Date(this.now()).toISOString()
    if (request.payload !== undefined) live.data.initialPayload = plain(request.payload)
    this.touch(live)
    const command: ExtensionPanelCommand = {
      kind: 'open',
      commandId: this.newId(),
      extensionId: record.extensionId,
      panelId: panel.id,
      sessionKey: live.data.sessionKey,
      ownerKind: owner.ownerKind,
      ownerId: owner.ownerId,
      focus,
      ...(request.payload !== undefined ? { payload: plain(request.payload) } : {})
    }
    const delivered = await this.broadcastCommand(command)
    return { sessionKey: live.data.sessionKey, shown: delivered > 0, pending: delivered === 0 }
  }

  /** Marks a session closed, ends its views (and their media) and tells the windows. */
  async closePanel(sessionKey: string): Promise<ExtensionPanelCloseResponse> {
    const parsed = parsePanelSessionKey(sessionKey)
    if (!parsed) throw new ExtensionPanelError('session_unknown', 'No such panel session.')
    const live = await this.session({ profileId: this.options.profileId, ...parsed }, false)
    for (const lease of this.leases.values()) if (lease.sessionKey === sessionKey) this.revokeLease(lease.leaseId)
    this.options.media.revokeSession(sessionKey)
    if (!live) return { sessionKey, closed: false }
    live.data.open = false
    this.touch(live)
    await this.broadcastCommand({ kind: 'close', commandId: this.newId(), extensionId: parsed.extensionId, panelId: parsed.panelId, sessionKey })
    return { sessionKey, closed: true }
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Attachment leases
  // -------------------------------------------------------------------------------------------------------------------

  /** Mints a single-use lease for one window to mount one view of a panel for an owner. */
  async attach(request: ExtensionPanelAttachRequest, connection: ExtensionPanelGuiConnection): Promise<ExtensionPanelAttachGrantResult> {
    if (request.profileId !== this.options.profileId) throw new ExtensionPanelError('profile_mismatch', 'The window is bound to another profile.')
    const record = this.activeRecord(request.extensionId)
    const { panel, capabilities } = this.panelOf(record, request.panelId)
    const owner: ExtensionPanelOwner = { ownerKind: request.ownerKind, ownerId: request.ownerId }
    await this.assertEligible(record.extensionId, owner)
    const key = this.sessionKeyFor(record.extensionId, panel, owner)
    const live = (await this.session(key, true, record.generation))!
    // The extension may have been fenced while the session loaded.
    const current = this.activeRecord(record.extensionId)
    if (current.generation !== record.generation) throw new ExtensionPanelError('lease_stale', 'The extension changed while the panel opened.')
    this.noteConnection(connection)
    const lease: LiveLease = {
      leaseId: this.newId(),
      sessionKey: live.data.sessionKey,
      extensionId: record.extensionId,
      panelId: panel.id,
      generation: record.generation,
      ownerKind: owner.ownerKind,
      ownerId: owner.ownerId,
      windowId: request.windowId,
      bindingEpoch: request.bindingEpoch,
      grantEpoch: this.grantEpochOf(owner),
      issuedAt: new Date(this.now()).toISOString(),
      connectionId: connection.id,
      revoked: false
    }
    this.leases.set(lease.leaseId, lease)
    this.options.media.openLease(lease.leaseId, { sessionKey: lease.sessionKey, extensionId: lease.extensionId, generation: lease.generation, ownerKind: lease.ownerKind, ownerId: lease.ownerId })
    if (!live.data.open) {
      live.data.open = true
      this.touch(live)
    }
    const { connectionId: _connectionId, revoked: _revoked, ...wire } = lease
    const since = request.sinceSeq ?? Number.POSITIVE_INFINITY
    return {
      lease: wire,
      entry: panel.entry,
      capabilities: plain(capabilities),
      session: {
        extensionId: record.extensionId,
        panelId: panel.id,
        sessionKey: live.data.sessionKey,
        scope: key.scopeKind,
        ownerKind: owner.ownerKind,
        ownerId: owner.ownerId,
        ...(live.data.initialPayload !== undefined ? { initialPayload: plain(live.data.initialPayload) } : {})
      },
      ...(live.data.viewState !== undefined ? { viewState: plain(live.data.viewState) } : {}),
      ...(live.data.state !== undefined ? { snapshot: plain(live.data.state) } : {}),
      seq: live.data.seq,
      replay: live.ring.filter((event) => event.seq > since).map((event) => plain(event))
    }
  }

  /** Ends a lease (the window unmounted the view). Only the connection holding it may. */
  detach(leaseId: string, connectionId?: string): void {
    const lease = this.leases.get(leaseId)
    if (!lease) return
    if (connectionId !== undefined && lease.connectionId !== connectionId) throw new ExtensionPanelError('not_owner', 'This window does not hold that panel.')
    this.revokeLease(leaseId)
  }

  private revokeLease(leaseId: string): void {
    const lease = this.leases.get(leaseId)
    if (!lease) return
    lease.revoked = true
    this.leases.delete(leaseId)
    this.options.media.revokeLease(leaseId)
  }

  /**
   * The live lease behind a call: held by this connection, not revoked, of the extension's active generation, the
   * window's current binding and the owner's current grant.
   */
  liveLease(leaseId: string, check: { connectionId?: string; bindingEpoch?: number } = {}): LiveLease {
    const lease = typeof leaseId === 'string' ? this.leases.get(leaseId) : undefined
    if (!lease) throw new ExtensionPanelError('lease_unknown', 'The panel is closed.')
    if (lease.revoked) throw new ExtensionPanelError('lease_revoked', 'The panel is closed.')
    if (check.connectionId !== undefined && lease.connectionId !== check.connectionId) throw new ExtensionPanelError('not_owner', 'This window does not hold that panel.')
    const record = this.options.getRecord(lease.extensionId)
    const stale =
      !record ||
      !isRecordRunning(record) ||
      record.generation !== lease.generation ||
      !this.options.isGenerationActive(lease.extensionId, lease.generation) ||
      (check.bindingEpoch !== undefined && check.bindingEpoch !== lease.bindingEpoch) ||
      this.grantEpochOf(lease) !== lease.grantEpoch ||
      !this.ownerEligibleNow(lease.extensionId, lease)
    if (stale) {
      this.revokeLease(leaseId)
      throw new ExtensionPanelError('lease_stale', 'The panel was closed because the extension or its connection changed.')
    }
    return lease
  }

  /** Events of a session after `afterSeq` still in its replay ring. */
  replay(sessionKey: string, afterSeq: number): ExtensionPanelEvent[] {
    return (this.sessions.get(sessionKey)?.ring ?? []).filter((event) => event.seq > afterSeq).map((event) => plain(event))
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Guest reads and writes
  // -------------------------------------------------------------------------------------------------------------------

  /** A file of the active package, inside the panel's own folder, for the guest's `mousse-ext://` request. */
  async readPackageAsset(leaseId: string, relPath: string, check: { connectionId?: string; bindingEpoch?: number } = {}): Promise<{ data: string; mimeType: string; contentType: string; size: number }> {
    const lease = this.liveLease(leaseId, check)
    const record = this.activeRecord(lease.extensionId)
    const { panel } = this.panelOf(record, lease.panelId)
    const valid = validateArchiveEntryPath(relPath)
    if (!valid.ok || valid.isDirectory) throw new ExtensionPanelError('asset_rejected', 'That file is not part of the panel.')
    const entry = validateArchiveEntryPath(panel.entry)
    if (!entry.ok) throw new ExtensionPanelError('asset_rejected', 'The panel entry is not valid.')
    const panelDir = entry.path.includes('/') ? entry.path.slice(0, entry.path.lastIndexOf('/')) : ''
    if (panelDir && !valid.path.startsWith(`${panelDir}/`)) throw new ExtensionPanelError('asset_rejected', 'That file is not part of the panel.')
    const root = this.options.blobDir(record.sha256)
    const target = join(root, ...valid.path.split('/'))
    let real: string
    let realRoot: string
    try {
      ;[real, realRoot] = await Promise.all([realpath(target), realpath(root)])
    } catch {
      throw new ExtensionPanelError('asset_rejected', 'That file is not part of the panel.')
    }
    if (!real.startsWith(realRoot + sep)) throw new ExtensionPanelError('asset_rejected', 'That file is not part of the panel.')
    const info = await stat(real).catch(() => undefined)
    if (!info?.isFile() || info.size > EXTENSION_PANEL_ASSET_MAX_BYTES) throw new ExtensionPanelError('asset_rejected', 'That file is not part of the panel.')
    const bytes = await readFile(real)
    // Fenced while reading: nothing is served.
    this.liveLease(leaseId, check)
    const contentType = contentTypeOf(valid.path)
    return { data: bytes.toString('base64'), mimeType: contentType.split(';')[0]!, contentType, size: bytes.length }
  }

  /** The guest's own view state for its session (`state.setState`). */
  async saveViewState(leaseId: string, state: unknown, check: { connectionId?: string; bindingEpoch?: number } = {}): Promise<void> {
    const lease = this.liveLease(leaseId, check)
    if (jsonBytes(state) > EXTENSION_PANEL_SNAPSHOT_MAX_BYTES) throw new ExtensionPanelError('too_large', 'The panel state is too large.')
    const parsed = parsePanelSessionKey(lease.sessionKey)!
    const live = await this.session({ profileId: this.options.profileId, ...parsed }, true, lease.generation)
    if (!live) throw new ExtensionPanelError('session_unknown', 'No such panel session.')
    live.data.viewState = plain(state)
    this.touch(live)
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Live events from the extension's MCP server
  // -------------------------------------------------------------------------------------------------------------------

  /**
   * A `notifications/mousse/panelEvent` from an extension's own MCP connection (`fromExtensionId` is the connection's,
   * never the payload's; `fromAccounts` the accounts its server was given). Only an existing session of that extension
   * and panel accepts it. Sequenced, kept in the replay ring, folded into the durable snapshot, and pushed only to the
   * windows holding a live lease on the session.
   */
  async pushPanelEvent(fromExtensionId: string, input: unknown, fromAccounts = ''): Promise<{ seq: number; delivered: number }> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ExtensionPanelError('invalid_payload', 'A panel event must be an object.')
    const raw = input as Record<string, unknown>
    const { panelId, sessionKey, event } = raw
    if (typeof panelId !== 'string' || typeof sessionKey !== 'string' || typeof event !== 'string' || !event || event.length > 128) {
      throw new ExtensionPanelError('invalid_payload', 'A panel event needs panelId, sessionKey and event.')
    }
    const parsed = parsePanelSessionKey(sessionKey)
    // Another extension's session, or a panel the key does not name: refused, whatever the payload claims.
    if (!parsed || parsed.extensionId !== fromExtensionId || parsed.panelId !== panelId) {
      throw new ExtensionPanelError('not_owner', 'That panel session belongs to another extension.')
    }
    const record = this.options.getRecord(fromExtensionId)
    if (!record || !isRecordRunning(record) || !this.options.isGenerationActive(fromExtensionId, record.generation)) {
      throw new ExtensionPanelError('inactive', 'The extension is not running.')
    }
    if (jsonBytes(raw.payload) > EXTENSION_PANEL_EVENT_MAX_BYTES) throw new ExtensionPanelError('too_large', 'The panel event is too large.')
    if (jsonBytes(raw.snapshot) > EXTENSION_PANEL_SNAPSHOT_MAX_BYTES) throw new ExtensionPanelError('too_large', 'The panel snapshot is too large.')
    const live = await this.session({ profileId: this.options.profileId, ...parsed }, false)
    if (!live || live.deleted) throw new ExtensionPanelError('session_unknown', 'No such panel session.')
    const accounts = parsed.scopeKind === 'profile' ? '' : this.accountsKeyOf(fromExtensionId, { ownerKind: parsed.scopeKind, ownerId: parsed.scopeId })
    if (accounts !== fromAccounts) throw new ExtensionPanelError('not_owner', 'That panel session uses other accounts.')
    const second = Math.floor(this.now() / 1000)
    if (live.rate.second !== second) live.rate = { second, count: 0 }
    if (++live.rate.count > EXTENSION_PANEL_EVENTS_PER_SECOND) throw new ExtensionPanelError('rate_limited', 'Too many panel events.')
    const seq = live.data.seq + 1
    live.data.seq = seq
    const message: ExtensionPanelEvent = {
      extensionId: fromExtensionId,
      panelId,
      sessionKey,
      seq,
      event,
      ...(raw.payload !== undefined ? { payload: plain(raw.payload) } : {}),
      ...(raw.snapshot !== undefined ? { snapshot: plain(raw.snapshot) } : {}),
      ts: new Date(this.now()).toISOString()
    }
    live.ring.push(message)
    if (live.ring.length > EXTENSION_PANEL_REPLAY_RING_SIZE) live.ring.splice(0, live.ring.length - EXTENSION_PANEL_REPLAY_RING_SIZE)
    if (raw.snapshot !== undefined) live.data.state = plain(raw.snapshot)
    live.data.generation = record.generation
    this.touch(live)
    const holders = new Set<string>()
    for (const lease of this.leases.values()) {
      if (lease.revoked || lease.sessionKey !== sessionKey || lease.generation !== record.generation) continue
      holders.add(lease.connectionId)
    }
    let delivered = 0
    await Promise.all(
      [...holders].map(async (connectionId) => {
        const connection = this.connections.get(connectionId)
        if (connection && (await this.emitTo(connection, 'extension.panelEvent', message))) delivered += 1
      })
    )
    return { seq, delivered }
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Tool calls from a panel
  // -------------------------------------------------------------------------------------------------------------------

  /** The `_meta["mousse/session"]` a call for this owner and session carries. */
  sessionMeta(extensionId: string, sessionKey: string, owner: ExtensionPanelOwner): ExtensionMcpSessionMeta {
    const workspaceRoot = this.options.workspaceRootOf?.(owner)
    return { extensionId, sessionKey, ownerKind: owner.ownerKind, ownerId: owner.ownerId, ...(workspaceRoot ? { workspaceRoot } : {}) }
  }

  /**
   * The session an agent's call to one of the extension's servers runs in, for `_meta["mousse/session"]`: the owner's
   * open session of that extension when one is loaded, else the session of its first approved panel. Undefined when the
   * extension is not running or has no approved panel. Synchronous: it reads only what is in memory.
   */
  agentSessionMeta(extensionId: string, owner: ExtensionPanelOwner): ExtensionMcpSessionMeta | undefined {
    let record: InstalledExtensionRecord
    try {
      record = this.activeRecord(extensionId)
    } catch {
      return undefined
    }
    if (!record.approvedAuthority.permissions.includes('sidePanel')) return undefined
    const approved = new Set(record.approvedAuthority.panelCapabilities.map((capabilities) => capabilities.panelId))
    const panels = (record.manifest.contributes?.sidePanels ?? []).filter((panel) => approved.has(panel.id))
    if (!panels.length) return undefined
    const keys = panels.map((panel) => panelSessionKeyString(this.sessionKeyFor(extensionId, panel, owner)))
    const open = keys.find((key) => this.sessions.get(key)?.data.open === true)
    return this.sessionMeta(extensionId, open ?? keys[0]!, owner)
  }

  /**
   * `window.mousseExtension.invokeTool`: one of the extension's own tools, under the owner's authority. The lease must
   * be live (generation, binding, grant), the server the extension's own, the owner still connected, and a tool that
   * does not declare itself read-only needs a click in the panel.
   */
  async invokeTool(
    request: { leaseId: string; serverId: string; toolName: string; args?: Record<string, unknown>; userGesture: boolean },
    check: { connectionId?: string; bindingEpoch?: number } = {}
  ): Promise<MousseExtensionToolResult> {
    const lease = this.liveLease(request.leaseId, check)
    const record = this.activeRecord(lease.extensionId)
    if (!(record.manifest.contributes?.mcpServers ?? []).some((server) => server.id === request.serverId)) {
      throw new ExtensionPanelError('unknown_server', `${record.manifest.name} has no server ${request.serverId}.`)
    }
    const owner: ExtensionPanelOwner = { ownerKind: lease.ownerKind, ownerId: lease.ownerId }
    await this.assertEligible(record.extensionId, owner)
    if (!this.options.describeTool || !this.options.callTool) throw new ExtensionPanelError('unknown_tool', 'Extension tools are not available.')
    const tool = await this.options.describeTool(record.extensionId, request.serverId, request.toolName)
    if (!tool) throw new ExtensionPanelError('unknown_tool', `No tool ${request.toolName} on ${request.serverId}.`)
    if (!tool.readOnly && request.userGesture !== true) throw new ExtensionPanelError('needs_gesture', 'This action needs a click in the panel.')
    // Anything may have changed while the tool was looked up.
    this.liveLease(request.leaseId, check)
    const dispatch: ExtensionPanelDispatch = {
      extensionId: record.extensionId,
      generation: lease.generation,
      serverId: request.serverId,
      toolName: request.toolName,
      // The owner's own rules run in `callTool` (they may wait): the lease, generation and connection are read again.
      assertActive: () => {
        this.liveLease(request.leaseId, check)
        if (!this.ownerEligibleNow(record.extensionId, owner)) {
          throw new ExtensionPanelError('not_eligible', `${record.extensionId} is not connected to this ${owner.ownerKind === 'bot' ? 'bot' : 'thread'}.`)
        }
      }
    }
    return this.options.callTool(tool, request.args ?? {}, this.sessionMeta(record.extensionId, lease.sessionKey, owner), owner, dispatch)
  }

  /**
   * An owner lost an extension (a bot disconnected from it on any switch, a thread muted): every lease and media lease
   * of that owner for that extension ends now, before anything waits, then its own sessions close in every window.
   * A profile-wide session stays open for others; only this owner's views of it end.
   */
  async revokeOwnerExtension(owner: ExtensionPanelOwner, extensionId: string): Promise<number> {
    for (const lease of [...this.leases.values()]) {
      if (lease.extensionId === extensionId && lease.ownerKind === owner.ownerKind && lease.ownerId === owner.ownerId) this.revokeLease(lease.leaseId)
    }
    let closed = 0
    for (const session of await this.listSessions(owner)) {
      if (session.key.extensionId !== extensionId || session.key.scopeKind !== owner.ownerKind || session.key.scopeId !== owner.ownerId) continue
      await this.closePanel(session.sessionKey)
      closed += 1
    }
    return closed
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Teardown and cleanup
  // -------------------------------------------------------------------------------------------------------------------

  /**
   * An extension's generation ended (disable, update, rollback, revoke, uninstall): every lease and media lease of it
   * ends now and every window tears down its guests. Session files stay (an uninstall that removes data deletes them).
   */
  async teardownExtension(extensionId: string, generation: number, reason: TeardownReason): Promise<void> {
    for (const lease of [...this.leases.values()]) if (lease.extensionId === extensionId) this.revokeLease(lease.leaseId)
    this.options.media.revokeExtension(extensionId)
    for (const live of this.sessions.values()) if (live.data.key.extensionId === extensionId) live.ring = []
    await this.broadcastCommand({ kind: 'teardown', commandId: this.newId(), extensionId, generation, reason })
  }

  /** Deletes every session file of an extension (uninstall with its data). */
  async deleteExtensionSessions(extensionId: string): Promise<void> {
    for (const [key, live] of this.sessions) {
      if (live.data.key.extensionId !== extensionId) continue
      this.forget(key, live)
    }
    const [extHex] = safeSessionStoragePath(extensionId, 'x', 'profile', 'x')
    await rm(join(this.options.sessionsDir, extHex), { recursive: true, force: true })
  }

  private forget(sessionKey: string, live: LiveSession): void {
    live.deleted = true
    if (live.writeTimer) clearTimeout(live.writeTimer)
    live.writeTimer = undefined
    this.sessions.delete(sessionKey)
    for (const lease of [...this.leases.values()]) if (lease.sessionKey === sessionKey) this.revokeLease(lease.leaseId)
    this.options.media.revokeSession(sessionKey)
  }

  /**
   * Which of an extension's accounts a bot, or every thread, may use changed: their views end, and what their sessions
   * kept from the earlier accounts is deleted.
   */
  async dropAccountSessions(extensionId: string, ownerKind: ExtensionPanelOwnerKind, ownerId?: string): Promise<void> {
    const mine = (kind: ExtensionPanelScope, id: string): boolean => kind === ownerKind && (ownerId === undefined || id === ownerId)
    for (const lease of [...this.leases.values()]) if (lease.extensionId === extensionId && mine(lease.ownerKind, lease.ownerId)) this.revokeLease(lease.leaseId)
    const dropped = [...this.sessions].filter(([, live]) => live.data.key.extensionId === extensionId && mine(live.data.key.scopeKind, live.data.key.scopeId))
    for (const [key, live] of dropped) this.forget(key, live)
    const [extHex, , fileName] = safeSessionStoragePath(extensionId, 'x', ownerKind, ownerId ?? 'x')
    const extDir = join(this.options.sessionsDir, extHex)
    for (const panelHex of await readdir(extDir).catch(() => [] as string[])) {
      for (const name of await readdir(join(extDir, panelHex)).catch(() => [] as string[])) {
        if (ownerId === undefined ? name.startsWith(`${ownerKind}-`) : name === fileName) await rm(join(extDir, panelHex, name), { force: true })
      }
    }
    for (const [sessionKey, live] of dropped) await this.broadcastCommand({ kind: 'close', commandId: this.newId(), extensionId, panelId: live.data.key.panelId, sessionKey })
  }

  /** A thread was deleted or a bot removed: its sessions' files go, its views close, its leases end. */
  async deleteOwnerSessions(ownerKind: ExtensionPanelOwnerKind, ownerId: string): Promise<number> {
    for (const lease of [...this.leases.values()]) if (lease.ownerKind === ownerKind && lease.ownerId === ownerId) this.revokeLease(lease.leaseId)
    for (const [key, live] of [...this.sessions]) {
      if (live.data.key.scopeKind === ownerKind && live.data.key.scopeId === ownerId) this.forget(key, live)
    }
    const fileName = safeSessionStoragePath('x', 'x', ownerKind, ownerId)[2]
    let removed = 0
    for (const extHex of await readdir(this.options.sessionsDir).catch(() => [] as string[])) {
      const extDir = join(this.options.sessionsDir, extHex)
      for (const panelHex of await readdir(extDir).catch(() => [] as string[])) {
        const file = join(extDir, panelHex, fileName)
        if (await stat(file).then((info) => info.isFile(), () => false)) {
          await rm(file, { force: true })
          removed += 1
        }
      }
    }
    return removed
  }

  /** Stops timers and ends every lease; writes what is pending. */
  async dispose(): Promise<void> {
    await this.flush()
    this.disposed = true
    for (const leaseId of [...this.leases.keys()]) this.revokeLease(leaseId)
    this.options.media.revokeAll()
    this.connections.clear()
  }
}
