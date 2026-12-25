import { createContext, useCallback, useContext, useEffect, useState } from 'react'
import type { GroupBotPresence } from '../../../shared/groups'

type Request = (method: string, input: unknown) => Promise<unknown>
const defaultRequest: Request = (method, input) =>
  window.mousse.platformRequest.request(method as never, input as never)

/** By bot: whether it can be reached. One that is not in it is not known. */
export type GroupBotsOnline = ReadonlyMap<string, boolean>
const NONE: GroupBotsOnline = new Map()
export const GroupBotsOnlineContext = createContext<GroupBotsOnline>(NONE)

/**
 * Whether a bot can be reached now, or undefined while nobody told. The Group's server reports every bot as not online,
 * so only its `online: true` counts; "Offline" is said only of a bot this computer answers for.
 */
export function useGroupBotOnline(): (bot: { botId: string; online: boolean; inactive?: true }) => boolean | undefined {
  const known = useContext(GroupBotsOnlineContext)
  return useCallback((bot) => (bot.inactive ? false : (known.get(bot.botId) ?? (bot.online || undefined))), [known])
}

/** What a list says beside a bot; nothing when it is not known. */
export function useGroupBotStatus(): (bot: Parameters<ReturnType<typeof useGroupBotOnline>>[0]) => 'Inactive' | 'Online' | 'Offline' | undefined {
  const online = useGroupBotOnline()
  return (bot) => {
    if (bot.inactive) return 'Inactive'
    const now = online(bot)
    return now === undefined ? undefined : now ? 'Online' : 'Offline'
  }
}

/** Follows this computer's bots in one Group: read when shown, and again each time the service says that it changed. */
export function useGroupBotsOnline(
  profileId: string,
  groupId: string,
  revision: string,
  enabled: boolean,
  request: Request = defaultRequest
): GroupBotsOnline {
  const scope = `${profileId}|${groupId}`
  const [state, setState] = useState<{ scope: string; bots: GroupBotsOnline }>({ scope, bots: NONE })
  useEffect(() => {
    if (!enabled) {
      setState({ scope, bots: NONE })
      return
    }
    let latest = 0
    const read = async () => {
      const mine = ++latest
      const { presence = [] } = await (request('groups.bots.bindings.list', {}) as Promise<{ presence?: GroupBotPresence[] }>).catch(
        () => ({ presence: undefined })
      )
      // An answer from before a later change, or for a Group or profile no longer shown, says nothing.
      if (mine !== latest) return
      setState({ scope, bots: new Map(presence.filter((p) => p.groupId === groupId).map((p) => [p.botId, p.online])) })
    }
    void read()
    const off = window.mousse?.chats?.onGroupBotPresence?.((change) => {
      if (change.profileId === profileId) void read()
    })
    return () => {
      latest = -1
      off?.()
    }
  }, [enabled, scope, profileId, groupId, revision, request])
  return enabled && state.scope === scope ? state.bots : NONE
}
