import type { GroupTool } from '../../../shared/groupTools'
import type { BotMcpTool } from '../../../shared/bots/personal/authority'
import type { BotMcpHost } from '../../bots/mcp/BotMcp'
import { canonicalJson, shortHash } from '../../integrations/revision'

/** The owner's MCP tools as they are set up now. An extension's are not among them: its connection is no grant for a Group. */
export interface GroupToolCatalogue {
  list(): GroupTool[]
  /** Undefined when the tool isn't there, or can't be told now. */
  find(serverId: string, tool: string): GroupTool | undefined
  /** Whether the servers were read since Mousse started. Before that a missing tool says nothing. */
  ready(): boolean
}

export function mcpGroupTools(mcp: () => Pick<BotMcpHost, 'servers' | 'binding' | 'listed'> | undefined): GroupToolCatalogue {
  type Host = NonNullable<ReturnType<typeof mcp>>
  type Server = ReturnType<Host['servers']>[number]
  const toolOf = (host: Host, server: Server, { tool, readOnlyHint }: Server['tools'][number]): GroupTool | undefined => {
    const binding = host.binding?.({ server: server.serverId, tool } as BotMcpTool)
    if (!binding) return undefined
    // A tool that stops saying it only reads is another one: whether it asks first rests on that.
    return { serverId: server.serverId, tool, serverName: server.name, digest: shortHash(canonicalJson({ binding, readOnlyHint: readOnlyHint ?? null }), 64) }
  }
  return {
    ready: () => mcp()?.listed?.() ?? false,
    list() {
      const host = mcp()
      return host ? host.servers().flatMap((server) => server.tools.flatMap((tool) => toolOf(host, server, tool) ?? [])) : []
    },
    find(serverId, name) {
      const host = mcp()
      const server = host?.servers().find((one) => one.serverId === serverId)
      const tool = server?.tools.find((one) => one.tool === name)
      return host && server && tool ? toolOf(host, server, tool) : undefined
    }
  }
}
