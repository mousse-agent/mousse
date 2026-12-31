import type { ResponderPlace } from './groupResponders'

/**
 * The owner's MCP tools that a personal bot may use in one channel when another of the owner's bots asks it there, or while
 * other people read the channel too. Only the owner gives them, one tool at a time. A bot can't, and no message can.
 */

/** One tool as it is set up now. `digest` covers its server's settings, its inputs and whether it says that it only reads. */
export type GroupTool = { serverId: string; tool: string; serverName: string; digest: string }

/** `changed`: not the tool the owner agreed to any more. `away`: its server can't be read now, or is gone. Neither can be used. */
export type GrantedGroupTool = Omit<GroupTool, 'digest'> & { digest: string; state: 'on' | 'changed' | 'away' }

export type GroupBotTools = {
  botId: string
  /** What a change is made for. Absent: nothing was ever given here. */
  version?: string
  tools: GrantedGroupTool[]
  /** Somebody else reads the channel than when these were given: none can be used until the owner chooses again. */
  readersChanged?: true
}

export type GroupToolsChange = ResponderPlace & {
  account: string
  botId: string
  opId: string
  /** The `version` this was made for, null for none. Another one now: refused (`stale_revision`). */
  expectedVersion: string | null
  /** The `readers` this was made for. */
  readers: string
  /** All that the bot has here from now on. Empty takes everything away. */
  tools: { serverId: string; tool: string; digest: string }[]
  /** Only takes tools away. It needs no check by the system and no connection, and is refused if it would give one. */
  removing?: true
}

export type GroupToolsCalls = {
  'groups.channelTools.list': [ResponderPlace & { botId: string }, {
    account: string
    /** The people who read what the bot answers, by member ID, and a digest of exactly them. */
    readerIds: string[]
    readers: string
    bot: GroupBotTools
    /** What could be given now. */
    available: GroupTool[]
  }]
  'groups.channelTools.save': [GroupToolsChange, { version: string }]
}
export const CHANNEL_TOOLS_METHODS = ['groups.channelTools.list', 'groups.channelTools.save'] as const satisfies readonly (keyof GroupToolsCalls)[]

/** As many as one bot can have in one channel. */
export const MAX_GROUP_TOOLS = 100
