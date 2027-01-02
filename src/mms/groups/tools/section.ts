import type { SetupKey } from '../../../shared/groupSetup'
import { MAX_GROUP_TOOLS, type GroupTool } from '../../../shared/groupTools'
import type { GroupSetupSection } from '../setup/section'
import type { ChannelTools } from './ChannelTools'
import type { GroupToolCatalogue } from './mcpTools'

/** One tool for one bot of the plan, in that bot's channel. All but `bot` is what Mousse found, never what was proposed. */
export type SetupTool = GroupTool & { bot: SetupKey; channel: SetupKey }
export type SetupTools = { tools: SetupTool[] }

const text = (value: unknown): value is string => typeof value === 'string' && !!value && value.length <= 200
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * The part of a Group setup that says which of the owner's MCP tools a bot may use when another bot of the plan asks it.
 * A bot proposes them by server and tool. The server's name and the tool's digest are read here, never taken from it, and
 * are in what the owner's yes covers: a tool that changed since is another part, and needs another yes.
 */
export function createToolsSection(deps: { tools: Pick<ChannelTools, 'add'>; catalogue: Pick<GroupToolCatalogue, 'list' | 'ready'> }): GroupSetupSection<SetupTools> {
  return {
    id: 'tools',
    title: 'Tools',
    schema: {
      type: 'object',
      description: "MCP tools of your owner that a bot of this plan may use in its channel when another of the bots asks it. Name only the ones its work needs. Without one it answers other bots with no MCP tool.",
      required: ['tools'],
      additionalProperties: false,
      properties: {
        tools: {
          type: 'array',
          maxItems: MAX_GROUP_TOOLS,
          items: {
            type: 'object',
            required: ['bot', 'server', 'tool'],
            additionalProperties: false,
            properties: {
              bot: { type: 'string', description: "The bot's key in this plan." },
              server: { type: 'string', description: 'The MCP server, by its ID or its name as mcp_servers lists it.' },
              tool: { type: 'string', description: "The tool's own name on that server." }
            }
          }
        }
      }
    },
    read(part, plan) {
      if (!isObject(part) || !Array.isArray(part.tools) || Object.keys(part).length !== 1) throw new Error('`tools` must be an object with one list, `tools`.')
      if (part.tools.length > MAX_GROUP_TOOLS) throw new Error(`Name at most ${MAX_GROUP_TOOLS} tools.`)
      if (!deps.catalogue.ready()) throw new Error("Your owner's MCP servers are still being read. Propose this again in a moment.")
      const known = deps.catalogue.list()
      const seen = new Set<string>()
      return {
        tools: part.tools.map((asked: unknown) => {
          if (!isObject(asked) || !text(asked.bot) || !text(asked.server) || !text(asked.tool) || Object.keys(asked).length !== 3)
            throw new Error('Each tool needs exactly `bot`, `server` and `tool`.')
          const bot = plan.bots.find((one) => one.key === asked.bot)
          if (!bot) throw new Error(`There is no bot "${asked.bot}" in this plan.`)
          const named = known.filter((one) => one.tool === asked.tool)
          const byId = named.filter((one) => one.serverId === asked.server)
          const found = byId.length ? byId : named.filter((one) => one.serverName === asked.server)
          if (found.length !== 1)
            throw new Error(found.length ? `More than one MCP server is called "${asked.server}". Name it by its ID.` : `There is no tool "${asked.tool}" on an MCP server "${asked.server}" now (see mcp_servers).`)
          const { serverId, tool, serverName, digest } = found[0]!
          const same = JSON.stringify([bot.key, serverId, tool])
          if (seen.has(same)) throw new Error(`"${asked.tool}" is named twice for "${asked.bot}".`)
          seen.add(same)
          return { bot: bot.key, channel: bot.channel, serverId, tool, serverName, digest }
        })
      }
    },
    lines: ({ tools }, names) => tools.map(({ bot, channel, serverName, tool }) => ({
      text: `${names.bot(bot)} may use ${tool} of ${serverName} in #${names.channel(channel)} when another of your bots asks it, until somebody else can read that channel. This doesn’t work yet: such a question gets no tools`,
      grants: true as const
    })),
    // All of one bot at once, so it never has some of them.
    steps: ({ tools }, names) => [...new Set(tools.map(({ bot }) => bot))].map((bot) => {
      const own = tools.filter((one) => one.bot === bot)
      return {
        id: `tools:${bot}`,
        text: `Give ${names.bot(bot)} its tools`,
        async run(at) {
          await deps.tools.add({
            account: at.account, groupId: at.groupId, memberId: at.memberId, channelId: at.channelId(own[0]!.channel), botId: at.botId(bot), opId: at.opId
          }, own.map(({ serverId, tool, digest }) => ({ serverId, tool, digest })), () => at.still() && !at.signal.aborted)
        }
      }
    })
  }
}
