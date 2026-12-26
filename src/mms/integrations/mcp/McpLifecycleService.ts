import { existsSync } from 'fs'
import { readFile } from 'fs/promises'
import { randomUUID } from 'crypto'
import type { IntegrationScope, McpServerConfig } from '../../../shared/integrations'
import { AppError } from '../../../shared/errors'
import type { McpCreateInput, McpUpdateInput, ManagedMcpRecord } from '../../../shared/integrations/lifecycle'
import { atomicWriteFile } from '../atomicWrite'
import {
  getManagedMcpArchivePath,
  getManagedMcpConfigPath,
  getManagedProjectMcpConfigPath,
  getProjectIdentity
} from '../nativePaths'
import type { IntegrationRuntimeContext } from '../profileContext'
import { revisionFromValue } from '../revision'
import { asRecord, isAllowedRemoteUrl, McpRegistry, mousseMcpServers, type MousseMcpEntry } from './McpRegistry'
import { McpManager } from './McpManager'
import { inferMcpAuthMode } from './authMode'
import { assertOwnedPath } from '../../profiles/pathSafety'

/** One of Mousse's own MCP files: `root` is the whole file, `stored` the part of it that holds the servers. */
interface ManagedMcpDocument {
  path: string
  root: Record<string, unknown>
  stored: Record<string, unknown>
  entries: MousseMcpEntry[]
}

interface McpArchive {
  version: 1
  servers: Record<string, unknown>
}

interface ManagedMcpEntry {
  id: string
  name: string
  transport: McpServerConfig['transport']
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
  authMode?: McpServerConfig['authMode']
  auth?: McpServerConfig['auth']
  enabled?: boolean
  enabledTools?: string[]
  deniedTools?: string[]
}

/** A refusal in words for the person: any other error reaches the window as a bare "Something went wrong". */
const refusal = (message: string, cause?: unknown): AppError =>
  new AppError({ code: 'mcp_change_refused', message, errorInfo: { category: 'invalid', retryable: false } }, cause)

export class McpLifecycleService {
  constructor(
    private readonly registry: McpRegistry,
    private readonly manager: McpManager
  ) {}

  private get context(): IntegrationRuntimeContext { return this.registry.context }

  async create(input: McpCreateInput): Promise<ManagedMcpRecord> {
    this.validateInput(input)
    const document = await this.readDocument(input.scope, input.projectPath)
    const key = input.scope === 'project'
      ? `mousse-project:${getProjectIdentity(input.projectPath!)}:${randomUUID()}`
      : randomUUID()
    const entry: ManagedMcpEntry = {
      id: key,
      name: input.name.trim(),
      transport: input.transport,
      command: input.command,
      args: input.args,
      env: input.env,
      cwd: input.cwd,
      url: input.url,
      headers: input.headers,
      authMode: input.authMode ?? inferMcpAuthMode(input as McpServerConfig),
      auth: input.auth,
      enabled: input.enable !== false,
      enabledTools: input.enabledTools,
      deniedTools: input.deniedTools
    }
    document.stored[key] = entry
    await this.write(document.path, document.root)
    this.manager.invalidateDiscoveryCache()
    // The file's layout decides the id its list gives the new server.
    const added = (await this.readDocument(input.scope, input.projectPath)).entries.find((candidate) => candidate.key === key)
    return this.loadRecord(added?.installationId ?? key, input.projectPath)
  }

  async update(input: McpUpdateInput): Promise<ManagedMcpRecord> {
    const found = await this.locate(input.installationId, input.projectPath)
    const stored = asRecord(found.value)
    if (!stored) throw refusal('MCP server entry must be an object.')
    if (input.expectedRevision && input.expectedRevision !== revisionFromValue(stored)) {
      throw new Error('MCP configuration revision conflict. Reload before saving.')
    }
    const patch = sanitizePatch(input)
    const name = input.name?.trim() ?? found.name
    // A server whose entry is broken can still be turned off.
    const onlyTurnsOff = patch.enabled === false && Object.keys(patch).length === 1 && name === found.name
    if (!onlyTurnsOff) this.validateInput({ ...stored, ...patch, name })
    found.document.stored[found.key] = { ...stored, ...patch, ...(name === found.name ? {} : { name }) }
    await this.write(found.document.path, found.document.root)
    await this.manager.restartServer(found.installationId)
    this.manager.invalidateDiscoveryCache()
    return this.loadRecord(found.installationId, input.projectPath)
  }

  async enable(installationId: string, enabled: boolean, projectPath?: string): Promise<ManagedMcpRecord> {
    return this.update({ installationId, enable: enabled, projectPath })
  }

  async delete(installationId: string, projectPath?: string): Promise<void> {
    const found = await this.locate(installationId, projectPath)
    const archive = await this.readArchive()
    archive.servers[found.installationId] = { name: found.name, ...(asRecord(found.value) ?? { value: found.value }), enabled: false, archived: true }
    await this.write(getManagedMcpArchivePath(this.context.profileRoot), archive)
    delete found.document.stored[found.key]
    await this.write(found.document.path, found.document.root)
    await this.manager.restartServer(found.installationId)
    await this.manager.revokeServer(found.installationId).catch(() => {})
    this.manager.invalidateDiscoveryCache()
  }

  async read(installationId: string, projectPath?: string): Promise<ManagedMcpRecord> {
    return this.loadRecord(installationId, projectPath)
  }

  private async loadRecord(installationId: string, projectPath?: string): Promise<ManagedMcpRecord> {
    const found = await this.locate(installationId, projectPath)
    const snapshot = await this.registry.discover({ projectPath, redactSecrets: true })
    const server = snapshot.servers.find((entry) => entry.installationId === found.installationId)
    if (!server) throw refusal(`MCP installation is not readable: ${installationId}`)
    return {
      installationId: server.installationId ?? server.id,
      server,
      enabled: server.enabled !== false,
      archived: false,
      revision: revisionFromValue(found.value),
      diagnostics: server.diagnostics ?? []
    }
  }

  private validateInput(input: Partial<McpCreateInput>): void {
    if (!input.name?.trim()) throw refusal('MCP server name is required.')
    if (input.transport === 'stdio' && !input.command?.trim()) {
      throw refusal('stdio MCP servers require a command.')
    }
    if ((input.transport === 'http' || input.transport === 'sse') && !input.url) {
      throw refusal('Remote MCP servers require a URL.')
    }
    if (input.url && !isAllowedRemoteUrl(input.url)) {
      throw refusal('MCP remote URL must be http(s) without embedded credentials.')
    }
    if (input.headers) {
      for (const [key, value] of Object.entries(input.headers)) {
        if (key.toLowerCase() === 'authorization' && value && !value.includes('${')) {
          // Stored, but must not be logged. Presence is enough for validation.
        }
        if (/[\r\n]/.test(key) || /[\r\n]/.test(value)) {
          throw refusal('MCP headers cannot contain CR/LF characters.')
        }
      }
    }
  }

  /** The entry in the profile's file, or the project's, that the list shows under this id. Never by name: another server may have it. */
  private async locate(installationId: string, projectPath?: string): Promise<MousseMcpEntry & { document: ManagedMcpDocument }> {
    const documents = [await this.readDocument('global')]
    if (projectPath) documents.push(await this.readDocument('project', projectPath))
    const [found, ...others] = documents.flatMap((document) =>
      document.entries.filter((entry) => entry.installationId === installationId).map((entry) => ({ ...entry, document })))
    if (!found) throw refusal('This MCP server is no longer in the list.')
    if (others.length) throw refusal(`More than one MCP server has the id ${installationId}, so none was changed.`)
    return found
  }

  private async readDocument(scope: IntegrationScope, projectPath?: string): Promise<ManagedMcpDocument> {
    const path = this.configPath(scope, projectPath)
    try {
      const root = existsSync(path) ? asRecord(JSON.parse(await readFile(path, 'utf-8'))) : { version: 1, servers: {} }
      const listed = root && mousseMcpServers(root, { source: scope === 'project' ? 'generated-agent' : 'mousse', managed: true })
      if (root && listed) return { path, root, ...listed }
      throw new Error('expected an object with servers or mcpServers')
    } catch (error) {
      throw refusal(`Nothing was changed: ${path} could not be read as a list of MCP servers.`, error)
    }
  }

  private async write(path: string, content: unknown): Promise<void> {
    try {
      await atomicWriteFile(path, `${JSON.stringify(content, null, 2)}\n`)
    } catch (error) {
      throw refusal(`Nothing was changed: ${path} could not be written.`, error)
    }
  }

  private configPath(scope: IntegrationScope, projectPath?: string): string {
    if (scope === 'project') {
      if (!projectPath) throw refusal('Project path is required for project-scoped MCP config.')
      return assertOwnedPath(
        this.context.profileRoot,
        getManagedProjectMcpConfigPath(this.context.profileRoot, projectPath),
        'project MCP config'
      )
    }
    return assertOwnedPath(
      this.context.profileRoot,
      getManagedMcpConfigPath(this.context.profileRoot),
      'profile MCP config'
    )
  }

  private async readArchive(): Promise<McpArchive> {
    const path = assertOwnedPath(
      this.context.profileRoot,
      getManagedMcpArchivePath(this.context.profileRoot),
      'MCP archive'
    )
    if (!existsSync(path)) return { version: 1, servers: {} }
    try {
      const parsed = JSON.parse(await readFile(path, 'utf-8')) as McpArchive
      if (parsed.version !== 1 || !parsed.servers || typeof parsed.servers !== 'object' || Array.isArray(parsed.servers)) throw new Error('invalid archive shape')
      return parsed
    } catch (error) {
      throw refusal(`Nothing was changed: ${path} could not be read.`, error)
    }
  }
}

function sanitizePatch(input: McpUpdateInput): Partial<ManagedMcpEntry> {
  const patch: Partial<ManagedMcpEntry> = {}
  if (input.transport) patch.transport = input.transport
  if (input.command !== undefined) patch.command = input.command
  if (input.args) patch.args = input.args
  if (input.env) patch.env = input.env
  if (input.cwd !== undefined) patch.cwd = input.cwd
  if (input.url !== undefined) patch.url = input.url
  if (input.headers) patch.headers = input.headers
  if (input.authMode) patch.authMode = input.authMode
  if (input.auth) patch.auth = input.auth
  if (typeof input.enable === 'boolean') patch.enabled = input.enable
  if (input.enabledTools) patch.enabledTools = input.enabledTools
  if (input.deniedTools) patch.deniedTools = input.deniedTools
  return patch
}
