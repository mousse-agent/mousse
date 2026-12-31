import type { GroupTool, GroupToolsCalls, GroupToolsChange } from '../../../src/shared/groupTools'

const coded = (code: string) => Object.assign(new Error(code), { code })
const tool = (serverId: string, serverName: string, name: string): GroupTool => ({ serverId, serverName, tool: name, digest: `${serverId}-${name}-1` })
export const TOOLS = [tool('mail', 'Mail', 'search_mail'), tool('mail', 'Mail', 'send_mail'), tool('sheets', 'Sheets', 'read_sheet')]

/** Stands in for `ChannelTools`: versions, readers, what a change was made for, and the system's check that comes before one. */
export function channelTools(memberId: string, readerIds: string[] = [memberId]) {
  const state = {
    account: 'account-1',
    readerIds,
    available: structuredClone(TOOLS),
    /** Whom the tools were given for. */
    givenFor: readerIds.join(),
    given: [] as GroupToolsChange['tools'],
    version: undefined as string | undefined,
    saves: [] as GroupToolsChange[],
    /** The next answer of the system's check. It is asked for a change that gives something. */
    confirms: true,
    checks: 0,
    /** Why the next save is refused, or `lost`: done, and its answer never came. */
    next: undefined as string | undefined,
    unreadable: false
  }
  const digest = () => state.readerIds.join()
  const give = (...names: string[]) => {
    state.given = state.available.filter((one) => names.includes(one.tool)).map(({ serverId, tool: name, digest: seen }) => ({ serverId, tool: name, digest: seen }))
    state.givenFor = digest()
    state.version = `v${Number(state.version?.slice(1) ?? 0) + 1}`
  }
  const request = async (method: string, input: never): Promise<unknown> => {
    if (method === 'groups.channelTools.list') {
      if (state.unreadable) throw coded('offline')
      return structuredClone<GroupToolsCalls['groups.channelTools.list'][1]>({
        account: state.account, readerIds: state.readerIds, readers: digest(), available: state.available,
        bot: {
          botId: (input as { botId: string }).botId, ...(state.version ? { version: state.version } : {}),
          ...(state.given.length && state.givenFor !== digest() ? { readersChanged: true as const } : {}),
          tools: state.given.map((one) => {
            const now = state.available.find((other) => other.serverId === one.serverId && other.tool === one.tool)
            return { ...one, serverName: now?.serverName ?? one.serverId, state: !now ? 'away' as const : now.digest === one.digest ? 'on' as const : 'changed' as const }
          })
        }
      })
    }
    if (method !== 'groups.channelTools.save') throw coded('method_not_available')
    const change = structuredClone(input as GroupToolsChange)
    state.saves.push(change)
    if (!change.removing) {
      state.checks++
      if (!state.confirms) throw coded('not_confirmed')
    }
    const { next } = state
    state.next = undefined
    if (next && next !== 'lost') throw coded(next)
    if (change.expectedVersion !== (state.version ?? null)) throw coded('stale_revision')
    if (!change.removing && change.readers !== digest()) throw coded('readers_changed')
    state.given = change.tools
    if (!change.removing) state.givenFor = change.readers
    state.version = `v${Number(state.version?.slice(1) ?? 0) + 1}`
    if (next) throw coded('timeout')
    return { version: state.version }
  }
  return { state, give, request }
}
