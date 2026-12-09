import type { AgentGrantSource } from '../../../shared/agents/types'
import type {
  McpServerConfig,
  McpToolDescriptor,
  MousseIntegrationsSettings,
  SkillDescriptor,
  SkillsRegistrySnapshot
} from '../../../shared/integrations'
import {
  actorAgentType,
  matchesIntegrationIdentity,
  policyEnabledForActor,
  toolIdentities,
  type IntegrationActor
} from '../../../shared/integrations/actor'

/**
 * Whether an extension's skills and MCP servers may reach a caller beyond what installation enables. Absent, every
 * enabled extension item is offered to callers without an explicit grant list (threads). Bots (Slice 3) pass a gate
 * built from `BotManifest.extensions`, so an extension never reaches a Bot it was not connected to.
 */
export type ExtensionAccessGate = (extensionId: string) => boolean

/** `ext:<extensionId>:<itemId>` → `<extensionId>`. */
export function extensionIdOfIntegration(id: string | undefined): string | undefined {
  const match = /^ext:([^:]+):/.exec(id ?? '')
  return match?.[1]
}

/**
 * The rule for one extension item (`source: 'extension'`): an explicit grant list must name it (its qualified id or
 * `ext:<extensionId>`); without one it is visible unless the gate refuses its extension. It never needs the profile's
 * `enabledSkills`/`enabledServers` selection: installing (and connecting) the extension is the selection.
 */
function extensionItemVisible(
  qualifiedId: string,
  explicitActorGrant: boolean,
  selected: ReadonlySet<string>,
  gate: ExtensionAccessGate | undefined
): boolean {
  const extensionId = extensionIdOfIntegration(qualifiedId)
  if (!extensionId) return false
  if (gate && !gate(extensionId)) return false
  if (explicitActorGrant) return selected.has(qualifiedId) || selected.has(`ext:${extensionId}`)
  return true
}

export function resolveEffectiveSkills(args: {
  snapshot: SkillsRegistrySnapshot
  settings: MousseIntegrationsSettings['skills']
  actor: IntegrationActor
  grantSource?: AgentGrantSource
  extensionAccess?: ExtensionAccessGate
}): SkillDescriptor[] {
  const { snapshot, settings, actor } = args
  if (!policyEnabledForActor(settings, actor)) return []

  // Inherited grants remain subject to the profile's live selection, even when the turn has a grant list.
  const explicitActorGrant = args.grantSource !== 'inherited' && Boolean(actor.skillIds?.length)
  const selected = new Set(explicitActorGrant ? actor.skillIds : settings.enabledSkills)
  const hasExtensionSkills = snapshot.skills.some((skill) => skill.source === 'extension')
  if (selected.size === 0 && !hasExtensionSkills) return []

  return snapshot.skills.filter((skill) => {
    if (skill.archived) return false
    if (skill.enabled === false) return false
    if (skill.source === 'extension') return extensionItemVisible(skill.installationId ?? skill.id, explicitActorGrant, selected, args.extensionAccess)
    const managed = skill.managed !== false && skill.source !== 'mousse-project-external'
    if (!managed && !explicitActorGrant) return false
    if (!managed) return Boolean(skill.installationId && selected.has(skill.installationId))
    if (skill.isActive === false) return false
    return matchesIntegrationIdentity(selected, [skill.installationId, skill.id])
  })
}

export function resolveEffectiveMcpServers(args: {
  servers: McpServerConfig[]
  settings: MousseIntegrationsSettings['mcp']
  actor: IntegrationActor
  extensionAccess?: ExtensionAccessGate
}): McpServerConfig[] {
  const { servers, settings, actor } = args
  if (!policyEnabledForActor(settings, actor)) return []

  const explicitActorGrant = Boolean(actor.mcpServerIds?.length)
  const selected = new Set(actor.mcpServerIds?.length ? actor.mcpServerIds : settings.enabledServers)
  const hasExtensionServers = servers.some((server) => server.source === 'extension')
  if (selected.size === 0 && !hasExtensionServers) return []

  return servers.filter((server) => {
    if (server.enabled === false || server.status === 'disabled') return false
    if (server.source === 'extension') return extensionItemVisible(server.installationId ?? server.id, explicitActorGrant, selected, args.extensionAccess)
    const managed = server.managed !== false && server.source !== 'mousse-project-external'
    if (!managed && !explicitActorGrant) return false
    if (!managed) return Boolean(server.installationId && selected.has(server.installationId))
    return matchesIntegrationIdentity(selected, [server.installationId, server.id])
  })
}

export function isMcpToolAllowedForActor(
  tool: McpToolDescriptor,
  server: McpServerConfig | undefined,
  actor: IntegrationActor
): boolean {
  if (!server || server.enabled === false || server.status === 'disabled') return false
  if (server.enabledTools?.length && !server.enabledTools.includes(tool.toolName)) return false
  if (server.deniedTools?.includes(tool.toolName)) return false
  if (!actor.mcpToolIds?.length) return true
  const allowed = new Set(actor.mcpToolIds)
  return matchesIntegrationIdentity(allowed, toolIdentities(tool))
}

export function describeActorGrant(actor: IntegrationActor): string {
  const agentType = actorAgentType(actor)
  if (actor.kind === 'main') return 'main-agent'
  if (agentType) return `agent:${agentType}`
  return actor.kind
}
