/**
 * Projects installed extensions into the profile's integrations (design §5): skills from `blobs/<sha256>/` with ids
 * `ext:<extensionId>:<skillId>`, MCP servers `ext:<extensionId>:<serverId>` launched only through the restricted
 * extension transport, and the connection rules (thread policy, project overrides, thread mutes) that decide where an
 * extension is on.
 *
 * Bot connections are not stored or decided here: `BotManifest.extensions` in `BotStore` owns them (Mousse Extensions
 * Rule 7). `isEnabledFor` asks the bot checker (`setBotExtensionChecker`) for a bot, and answers `false` without one.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  extensionQualifiedSkillId,
  extensionSecretName,
  networkPermissionHost,
  resolveCommandForTarget
} from '../../shared/extensions/manifest'
import type { ExtensionMcpServerContribution, ExtensionsChangedEventData, InstalledExtensionRecord } from '../../shared/extensions/types'
import type { McpServerConfig, SkillDescriptor } from '../../shared/integrations'
import type { ExtensionMcpCaller, ExtensionMcpLaunch, ExtensionMcpLaunchResolver, ExtensionMcpServerConfig } from '../integrations/mcp/extensionTransport'
import type { ExtensionMcpServerProvider } from '../integrations/mcp/McpRegistry'
import type { ExtensionSkillProvider } from '../integrations/skills/SkillsRegistry'
import { sha256Bytes } from '../integrations/revision'
import { splitSkillMarkdown } from '../integrations/skills/yamlFrontmatter'
import { allowedAccounts, type ExtensionStateStore, type ProjectOverrides, type ThreadMutes } from './ExtensionStateStore'
import { onlyAccounts } from './extensionAccounts'
import { isRecordRunning } from './ExtensionInstallerService'
import { declaredSecretSlots } from './extensionSecrets'

const EXTENSION_ROOT_PREFIX = '${extensionRoot}/'

export interface ExtensionConnectionSubject {
  projectId?: string
  threadId?: string
  /** Bot chats: decided by `BotManifest.extensions` (Slice 3), never by MMS extension state. */
  botId?: string
}

/** One active search provider projected from an installed extension's `contributes.searchProviders`. */
export interface ExtensionSearchProviderDescriptor {
  extensionId: string
  extensionName: string
  generation: number
  providerId: string
  name: string
  serverId: string
  installationId: string
  protocolVersion: 1
  keyPool?: string
  local: boolean
  destinations: string[]
}

export interface ExtensionIntegrationBridgeOptions {
  store: ExtensionStateStore
  /** The installer's fence: only the active generation of an extension may serve. */
  isGenerationActive: (extensionId: string, generation: number) => boolean
  /** Lifetime signal aborted as soon as `generation` is fenced (update, disable, uninstall, failure). */
  generationLifetime?: (extensionId: string, generation: number) => AbortSignal | undefined
  platform?: string
  arch?: string
  /** Maps a project folder to its stable project id (for project overrides). */
  resolveProjectId?: (projectPath: string) => string | undefined
  /** Reads an `ext.<id>.<slot>` secret from the profile store only. */
  readSecret?: (name: string) => string | undefined
  invalidateSkills?: () => void
  closeMcpConnections?: (extensionIds: string[]) => Promise<void>
  emitChanged?: (data: ExtensionsChangedEventData) => void
}

/** Whether `extensionId` is connected to `botId` and switched on now (`BotStore.botExtensionConnected`). */
export type BotExtensionChecker = (botId: string, extensionId: string) => boolean

/**
 * Whether an extension is on for a thread or project under its policy, project overrides and thread mutes; for a bot
 * (its own chat, or a thread it launched, `ownBotOf`) only through `botConnected`, never the thread defaults.
 */
export function isExtensionEnabledFor(
  record: InstalledExtensionRecord,
  subject: ExtensionConnectionSubject,
  connections: { overrides: ProjectOverrides; mutes: ThreadMutes },
  botConnected?: BotExtensionChecker
): boolean {
  if (!isRecordRunning(record)) return false
  if (subject.botId) {
    try {
      return botConnected?.(subject.botId, record.extensionId) === true
    } catch {
      return false
    }
  }
  if (subject.threadId && connections.mutes[subject.threadId]?.includes(record.extensionId)) return false
  const override = subject.projectId ? connections.overrides[subject.projectId]?.[record.extensionId] : undefined
  if (override) return override.enabled
  return record.threadPolicy === 'all'
}

export class ExtensionIntegrationBridge implements ExtensionSkillProvider, ExtensionMcpServerProvider, ExtensionMcpLaunchResolver {
  private readonly store: ExtensionStateStore
  private readonly options: ExtensionIntegrationBridgeOptions
  private readonly runtimeTarget: string
  private botChecker?: BotExtensionChecker

  constructor(options: ExtensionIntegrationBridgeOptions) {
    this.store = options.store
    this.options = options
    this.runtimeTarget = `${options.platform ?? process.platform}-${options.arch ?? process.arch}`
  }

  /**
   * Who answers whether an extension is connected to a bot (`BotStore`, the one owner of bot connections). Without
   * one, no bot is connected to anything (fail closed).
   */
  setBotExtensionChecker(checker: BotExtensionChecker | undefined): void {
    this.botChecker = checker
  }

  /** Resolves a project folder path to its stable project id, when the host wired a resolver. */
  resolveProjectId(projectPath: string): string | undefined {
    return this.options.resolveProjectId?.(projectPath)
  }

  /** Lifetime signal aborted as soon as `generation` is fenced, when the installer wired one. */
  generationLifetime(extensionId: string, generation: number): AbortSignal | undefined {
    return this.options.generationLifetime?.(extensionId, generation)
  }

  /**
   * Whether `extensionId` is explicitly muted for `threadId` or explicitly disabled for `projectId`
   * (independent of `threadPolicy`, used so bot-launched threads still honor explicit mutes and project disables).
   */
  async isExplicitlyBlockedForThread(extensionId: string, subject: { threadId?: string; projectId?: string }): Promise<boolean> {
    const connections = await this.store.readConnections()
    this.connections = connections
    if (subject.threadId && connections.mutes[subject.threadId]?.includes(extensionId)) return true
    if (subject.projectId && connections.overrides[subject.projectId]?.[extensionId]?.enabled === false) return true
    return false
  }

  /** Active records only: running status and the installer's current generation. */
  private activeRecords(): InstalledExtensionRecord[] {
    if (this.store.isLoaded?.() === false) return []
    return this.store.listInstalled().filter((record) => isRecordRunning(record) && this.options.isGenerationActive(record.extensionId, record.generation))
  }

  private activeRecord(extensionId: string, generation?: number): InstalledExtensionRecord | undefined {
    if (this.store.isLoaded?.() === false) return undefined
    const record = this.store.getInstalled(extensionId)
    if (!record || !isRecordRunning(record) || !this.options.isGenerationActive(extensionId, record.generation)) return undefined
    if (generation !== undefined && record.generation !== generation) return undefined
    return record
  }

  /**
   * The one answer to whether an extension is on for a caller (Mousse Extensions Rule 7): a bot (its own chat, or a
   * thread it launched or a subagent below one) only through its connection; a thread through the extension's thread
   * policy, the project's override and the thread's mute. Every dispatcher asks this (or `isEnabledForNow`).
   */
  async isEnabledFor(extensionId: string, subject: ExtensionConnectionSubject): Promise<boolean> {
    const record = this.activeRecord(extensionId)
    if (!record) return false
    // A bot's connection is read live from its owner (no MMS extension state): checked even before state is read.
    if (subject.botId) return isExtensionEnabledFor(record, subject, { overrides: {}, mutes: {} }, this.botChecker)
    const connections = await this.store.readConnections()
    this.connections = connections
    return isExtensionEnabledFor(record, subject, connections, this.botChecker)
  }

  /**
   * `isEnabledFor` for a synchronous caller (a relay listing, a final dispatch fence): the same rules over the last
   * project overrides and thread mutes read. Every connection change reconciles the bridge (`reconcile`), which reads
   * them again before telling anyone, so the snapshot is never older than the last change a client saw.
   */
  isEnabledForNow(extensionId: string, subject: ExtensionConnectionSubject): boolean {
    const record = this.activeRecord(extensionId)
    if (!record) return false
    if (subject.botId) return isExtensionEnabledFor(record, subject, { overrides: {}, mutes: {} }, this.botChecker)
    // Before the first read: thread mutes are unknown, so a thread is refused rather than let past a mute.
    if (!this.connections) {
      void this.refreshConnections()
      return false
    }
    return isExtensionEnabledFor(record, subject, this.connections, this.botChecker)
  }

  /**
   * Whether an MCP server may be listed and called for `subject`: any server that is not an extension's, and an
   * extension's server (`ext:<extensionId>:<serverId>`) only while `isEnabledForNow` says so.
   */
  isServerAllowedForTurn(installationId: string, subject: ExtensionConnectionSubject): boolean {
    const extensionId = extensionIdOfInstallation(installationId)
    return extensionId === undefined || this.isEnabledForNow(extensionId, subject)
  }

  /** Whether a skill may be listed and loaded for `subject`: any skill that is not an extension's, else as its extension. */
  isSkillAllowedForTurn(skill: string | Pick<SkillDescriptor, 'id' | 'source' | 'metadata'>, subject: ExtensionConnectionSubject): boolean {
    const extensionId = typeof skill === 'string' ? extensionIdOfInstallation(skill) : extensionIdOfSkill(skill)
    return extensionId === undefined || (extensionId !== '' && this.isEnabledForNow(extensionId, subject))
  }

  /** Project overrides and thread mutes as last read (`isEnabledForNow`); undefined until the first read. */
  private connections?: { overrides: ProjectOverrides; mutes: ThreadMutes }

  /** Reads project overrides and thread mutes again; a read that fails keeps the last snapshot. */
  async refreshConnections(): Promise<void> {
    try {
      this.connections = await this.store.readConnections()
    } catch {
      // Kept: the next change or read tries again.
    }
  }

  /**
   * Every active record: discovery never applies a thread or bot policy (Mousse Extensions Rule 7). A thread policy
   * `off` must not take an extension's servers and skills away from a bot connected to it; each caller's own policy is
   * applied at listing and dispatch (`isServerAllowedForTurn`, `isSkillAllowedForTurn`).
   */
  private async visibleRecords(): Promise<InstalledExtensionRecord[]> {
    await this.refreshConnections()
    return this.activeRecords()
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Skills
  // -------------------------------------------------------------------------------------------------------------------

  async listSkills(_options: { projectPath?: string }): Promise<SkillDescriptor[]> {
    const skills: SkillDescriptor[] = []
    for (const record of await this.visibleRecords()) {
      const root = this.store.blobDir(record.sha256)
      for (const contribution of record.manifest.contributes?.skills ?? []) {
        const rootPath = join(root, ...contribution.path.replace(/\/+$/, '').split('/'))
        const skillPath = join(rootPath, 'SKILL.md')
        const bytes = await readFile(skillPath).catch(() => undefined)
        if (!bytes) continue
        const parsed = splitSkillMarkdown(bytes.toString('utf8'))
        const name = typeof parsed.attributes.name === 'string' ? parsed.attributes.name : contribution.id
        const description = typeof parsed.attributes.description === 'string' ? parsed.attributes.description : ''
        const id = extensionQualifiedSkillId(record.extensionId, contribution.id)
        skills.push({
          id,
          name,
          description,
          rootPath,
          skillPath,
          scope: 'global',
          source: 'extension',
          installationId: id,
          revision: `${record.generation}:${record.sha256}`,
          contentHash: sha256Bytes(bytes),
          metadata: { extensionId: record.extensionId, extensionName: record.manifest.name, generation: record.generation, sha256: record.sha256 },
          ...(parsed.error ? { diagnostics: [{ level: 'warning' as const, message: parsed.error, source: 'extension', path: skillPath }] } : {})
        })
      }
    }
    return skills
  }

  async assertSkillReadable(skill: SkillDescriptor): Promise<void> {
    const meta = skill.metadata ?? {}
    const extensionId = typeof meta.extensionId === 'string' ? meta.extensionId : undefined
    const generation = typeof meta.generation === 'number' ? meta.generation : undefined
    const record = extensionId ? this.activeRecord(extensionId, generation) : undefined
    if (!record || record.sha256 !== meta.sha256) throw new Error(`Skill installation is no longer available: ${skill.id}`)
    if (!skill.skillPath.startsWith(this.store.blobDir(record.sha256))) throw new Error(`Skill installation is no longer available: ${skill.id}`)
  }

  // -------------------------------------------------------------------------------------------------------------------
  // MCP servers
  // -------------------------------------------------------------------------------------------------------------------

  async listMcpServers(_options: { projectPath?: string }): Promise<McpServerConfig[]> {
    const servers: ExtensionMcpServerConfig[] = []
    for (const record of await this.visibleRecords()) {
      for (const server of record.manifest.contributes?.mcpServers ?? []) {
        const id = `ext:${record.extensionId}:${server.id}`
        const launch = this.launchFor(record, server)
        servers.push({
          id,
          name: server.name ?? `${record.manifest.name}: ${server.id}`,
          source: 'extension',
          scope: 'global',
          transport: server.transport,
          status: launch ? 'configured' : 'failed',
          enabled: true,
          installationId: id,
          configRevision: sha256Bytes(`${record.generation}:${record.sha256}:${server.id}`),
          authMode: 'static',
          ...(launch ? {} : { diagnostics: [{ level: 'error' as const, message: `No command for ${this.runtimeTarget}.`, source: 'extension' }] }),
          extensionId: record.extensionId,
          extensionName: record.manifest.name,
          extensionRoot: this.store.blobDir(record.sha256),
          allowedSecretSlots: envSecretSlots(record),
          allowedConnectHosts: allowedHosts(record),
          extensionGeneration: record.generation,
          ...(server.private ? { privateOnly: true } : {})
        })
      }
    }
    return servers
  }

  /** Active search providers declared in `contributes.searchProviders` whose backing server is launchable. */
  listSearchProviders(): ExtensionSearchProviderDescriptor[] {
    const providers: ExtensionSearchProviderDescriptor[] = []
    for (const record of this.activeRecords()) {
      for (const provider of record.manifest.contributes?.searchProviders ?? []) {
        const server = record.manifest.contributes?.mcpServers?.find((item) => item.id === provider.server)
        if (!server || !this.launchFor(record, server)) continue
        providers.push({
          extensionId: record.extensionId,
          extensionName: record.manifest.name,
          generation: record.generation,
          providerId: provider.id,
          name: provider.name ?? record.manifest.name,
          serverId: server.id,
          installationId: `ext:${record.extensionId}:${server.id}`,
          protocolVersion: provider.protocolVersion,
          ...(provider.keyPool ? { keyPool: provider.keyPool } : {}),
          local: provider.local === true,
          destinations: [...(provider.destinations ?? [])]
        })
      }
    }
    return providers
  }

  /** Resolves one active search provider by extension id and provider id, or undefined if inactive/missing. */
  resolveSearchProvider(extensionId: string, providerId: string): ExtensionSearchProviderDescriptor | undefined {
    const record = this.activeRecord(extensionId)
    if (!record) return undefined
    const provider = record.manifest.contributes?.searchProviders?.find((item) => item.id === providerId)
    if (!provider) return undefined
    const server = record.manifest.contributes?.mcpServers?.find((item) => item.id === provider.server)
    if (!server || !this.launchFor(record, server)) return undefined
    return {
      extensionId: record.extensionId,
      extensionName: record.manifest.name,
      generation: record.generation,
      providerId: provider.id,
      name: provider.name ?? record.manifest.name,
      serverId: server.id,
      installationId: `ext:${record.extensionId}:${server.id}`,
      protocolVersion: provider.protocolVersion,
      ...(provider.keyPool ? { keyPool: provider.keyPool } : {}),
      local: provider.local === true,
      destinations: [...(provider.destinations ?? [])]
    }
  }

  /** The launch MMS trusts: rebuilt from the active installed record, never from the config passed in. */
  resolveLaunch(server: McpServerConfig, accounts?: readonly string[]): ExtensionMcpLaunch | undefined {
    const match = /^ext:([^:]+):([^:]+)$/.exec(server.installationId ?? server.id)
    if (!match) return undefined
    const [, extensionId, serverId] = match
    const generation = (server as Partial<ExtensionMcpServerConfig>).extensionGeneration
    const record = this.activeRecord(extensionId!, generation)
    const contribution = record?.manifest.contributes?.mcpServers?.find((item) => item.id === serverId)
    return record && contribution ? this.launchFor(record, contribution, accounts) : undefined
  }

  accountsFor(server: Pick<McpServerConfig, 'id' | 'installationId'>, caller?: ExtensionMcpCaller): readonly string[] | undefined {
    const extensionId = extensionIdOfInstallation(server.installationId ?? server.id)
    return extensionId === undefined ? undefined : this.accountsOf(extensionId, caller)
  }

  /** `accountsFor` by extension id. An extension without an `accounts` setting has nothing to limit. */
  accountsOf(extensionId: string, caller?: ExtensionMcpCaller): readonly string[] | undefined {
    const record = this.store.isLoaded?.() === false ? undefined : this.store.getInstalled(extensionId)
    if (!record || !accountsKey(record)) return undefined
    const access = this.store.readAccess(extensionId)
    if (caller) return allowedAccounts(access, caller.ownerKind === 'bot' ? caller.ownerId : undefined)
    return access.damaged || [access.threads ?? 'all', ...Object.values(access.bots)].some((choice) => choice !== 'all') ? [] : undefined
  }

  private launchFor(record: InstalledExtensionRecord, server: ExtensionMcpServerContribution, accounts?: readonly string[]): ExtensionMcpLaunch | undefined {
    const extensionRoot = this.store.blobDir(record.sha256)
    const key = accountsKey(record)
    const accountsSecret = key && extensionSecretName(record.extensionId, key)
    const poolSecretNames = new Set(
      (record.manifest.contributes?.settings ?? [])
        .filter((setting) => setting.kind === 'secretPool')
        .map((setting) => extensionSecretName(record.extensionId, setting.key))
    )
    const base = {
      extensionId: record.extensionId,
      generation: record.generation,
      extensionRoot,
      declaredSecretSlots: envSecretSlots(record),
      allowedHosts: allowedHosts(record),
      resolveSecret: (name: string) => {
        if (!name.startsWith(`ext.${record.extensionId}.`)) return undefined
        // `secretPool` keys are supplied per attempt by Mousse, never dumped into env or headers.
        if (poolSecretNames.has(name)) return undefined
        const value = this.options.readSecret?.(name)
        return accounts && name === accountsSecret ? onlyAccounts(value, accounts) : value
      }
    }
    if (server.transport !== 'stdio') return { ...base, transport: server.transport, url: server.url, headers: server.headers }
    const target = record.target === 'universal' ? this.runtimeTarget : record.target
    const command =
      resolveCommandForTarget(server.command, target as InstalledExtensionRecord['target']) ?? resolveCommandForTarget(server.command, 'universal')
    if (!command?.startsWith(EXTENSION_ROOT_PREFIX)) return undefined
    return {
      ...base,
      transport: 'stdio',
      command: join(extensionRoot, ...command.slice(EXTENSION_ROOT_PREFIX.length).split('/')),
      args: (server.args ?? []).map((arg) => arg.split('${extensionRoot}').join(extensionRoot)),
      env: server.env
    }
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Lifecycle hooks for the installer
  // -------------------------------------------------------------------------------------------------------------------

  /** Stops the extension's MCP processes and connections and waits for them to exit. */
  async teardown(extensionId: string): Promise<void> {
    await this.options.closeMcpConnections?.([extensionId])
  }

  /** Refreshes skills, MCP discovery (and through it the relay catalog) and tells clients. */
  async reconcile(reason: ExtensionsChangedEventData['reason'], extensionIds: string[]): Promise<void> {
    // A connection change (thread policy, project override, mute) holds for every dispatcher before anyone is told.
    await this.refreshConnections()
    this.options.invalidateSkills?.()
    await this.options.closeMcpConnections?.(extensionIds)
    this.options.emitChanged?.({ extensionIds, reason })
  }
}

/** The extension of an `ext:<extensionId>:<id>` installation or qualified skill id; undefined for any other. */
export function extensionIdOfInstallation(id: string): string | undefined {
  return /^ext:([^:]+):[^:]+$/.exec(id)?.[1]
}

/** The extension an extension skill belongs to ('' for one that names none), undefined for any other skill. */
function extensionIdOfSkill(skill: Pick<SkillDescriptor, 'id' | 'source' | 'metadata'>): string | undefined {
  if (skill.source !== 'extension') return extensionIdOfInstallation(skill.id)
  const fromMeta = skill.metadata?.extensionId
  return typeof fromMeta === 'string' ? fromMeta : (extensionIdOfInstallation(skill.id) ?? '')
}

/** The key of its `accounts` setting (a manifest has at most one). */
function accountsKey(record: InstalledExtensionRecord): string | undefined {
  return record.manifest.contributes?.settings?.find((setting) => setting.kind === 'accounts')?.key
}

function secretSlots(record: InstalledExtensionRecord): string[] {
  return declaredSecretSlots(record)
}

function envSecretSlots(record: InstalledExtensionRecord): string[] {
  return (record.manifest.contributes?.settings ?? [])
    .filter((setting) => setting.kind === 'secret' || setting.kind === 'accounts')
    .map((setting) => setting.key)
}

function allowedHosts(record: InstalledExtensionRecord): string[] {
  // The approved authority, not the manifest: a host the user never approved is never reachable.
  return record.approvedAuthority.permissions.flatMap((permission) => {
    const host = networkPermissionHost(permission)
    return host ? [host] : []
  })
}
