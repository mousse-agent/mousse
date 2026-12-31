import type { GroupItem, GroupItemTurn, GroupTargetsPort } from '../../../shared/groupTargets'
import { channelsText } from './summaryFormat'

/** The targets and tasks a summary may tell of, and the version they were read at. */
export type RollupItems = { version: number; items: GroupItem[] }
/** What an earlier summary told already: everything up to `version` in `channels`. */
export type ToldItems = { version: number; channels: string[] }

export interface RollupTasksDeps {
  /** The bots of this computer that answer in that channel. Throws while they are not known yet. */
  homes: (groupId: string, channelId: string) => string[]
  list: GroupTargetsPort['list']
}

const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code
/** Nothing was approved for this Group, or for this bot any more. Any other error says that it can't be told now. */
const NONE = new Set<unknown>(['not_available', 'access_denied'])

/** The summary goes out only at the revision its readers were checked at (`ChannelSchedules`). */
const GUARDED: GroupItemTurn = { carries: () => true }

/**
 * The state of `from` for the readers of `channelId`, read with the rights of the bots that answer there: only what their
 * owner let them tell in that channel. Undefined when there is no such bot, or none was given a view.
 */
export const rollupTasks = ({ homes, list }: RollupTasksDeps) =>
  async (groupId: string, channelId: string, from: readonly string[]): Promise<RollupItems | undefined> => {
    const found = new Map<string, GroupItem>()
    let version: number | undefined
    for (const botId of homes(groupId, channelId)) {
      try {
        const page = await list(botId, { groupId }, GUARDED)
        // The earlier one of two: what changed between the reads is told again rather than never.
        version = Math.min(version ?? page.version, page.version)
        for (const item of page.items) if (from.includes(item.channelId)) found.set(item.itemId, item)
      } catch (error) {
        if (!NONE.has(codeOf(error))) throw error
      }
    }
    return version === undefined || !found.size ? undefined : { version, items: [...found.values()] }
  }

/** Changed since the last summary. Of a channel that was not told of yet, all that is still to do. */
export const newItems = ({ items }: RollupItems, told: ToldItems | undefined): GroupItem[] =>
  items.filter(({ channelId, changedAt, state }) =>
    told?.channels.includes(channelId) ? changedAt > told.version : state !== 'done' && state !== 'dropped')

const oneLine = (text: string) => text.replace(/\s+/gu, ' ').trim()

function lineOf({ kind, title, state, measure, due, note }: GroupItem): string {
  const parts = [
    oneLine(title), state,
    ...(measure ? [`${measure.now} of ${measure.goal} ${oneLine(measure.unit)}`] : []),
    ...(due ? [`due ${due}`] : []),
    ...(note ? [oneLine(note)] : [])
  ]
  return `- ${kind === 'target' ? 'Target' : 'Task'}: ${parts.join(' · ')}`
}

/**
 * What changed, and what is still blocked, by channel. It is written here and not by a model, so nothing is guessed. It is
 * empty when nothing changed: being blocked for another day is no news by itself. What does not fit in `bytes` is counted.
 */
export function tasksText(now: RollupItems, told: ToldItems | undefined, names: Readonly<Record<string, string>>, bytes: number): string {
  const news = newItems(now, told)
  if (!news.length) return ''
  const shown = [...news, ...now.items.filter((item) => item.state === 'blocked' && !news.includes(item))]
  const lines: string[] = ['Targets and tasks']
  let left = bytes - 100
  let more = 0
  for (const channelId of new Set(shown.map((item) => item.channelId))) {
    let heading: string | undefined = `#${names[channelId] ?? 'a channel'}`
    for (const item of shown.filter((one) => one.channelId === channelId).sort((a, b) => Number(b.kind === 'target') - Number(a.kind === 'target'))) {
      const added = [...(heading ? [heading] : []), lineOf(item)]
      const size = Buffer.byteLength(added.join('\n')) + 1
      if (size > left) {
        more++
        continue
      }
      left -= size
      heading = undefined
      lines.push(...added)
    }
  }
  return [...lines, ...(more ? [`${more} more ${more === 1 ? 'does' : 'do'} not fit here.`] : [])].join('\n')
}

export const TASKS_UNREAD = 'Targets and tasks could not be read for this summary.'

/** The channels whose handed-over work may be missing. `unread`: it can't be told now; `channels` are those known before. */
export type ToldGap = { channels: string[]; unread?: true }

/** Only ever channels of `from`, whatever is answered. */
export function readGap(missing: () => string[], from: readonly string[], told: ToldGap | undefined): ToldGap {
  try {
    const found = new Set(missing())
    return { channels: from.filter((channelId) => found.has(channelId)).sort() }
  } catch {
    return { channels: told?.channels ?? [], unread: true }
  }
}

/** One line, said once for the same channels. It names them and nothing else: not what is missing, whose it is or why. */
export function gapText(now: ToldGap, told: ToldGap | undefined, names: Readonly<Record<string, string>>): string {
  if (now.unread) return told?.unread ? '' : 'Some handed-over work may be missing here.'
  if (!now.channels.length || String(now.channels) === String(told?.channels ?? [])) return ''
  return `Some work handed to #${channelsText(now.channels.map((channelId) => names[channelId] ?? 'a channel'))} may be missing here.`
}
