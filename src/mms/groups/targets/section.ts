import { isSetupKey, type GroupSetupPlan, type SetupKey } from '../../../shared/groupSetup'
import {
  isGroupItemDue, isGroupItemNumber, isGroupItemTitle, isGroupItemUnit, MAX_GROUP_ITEM_TITLE, MAX_GROUP_ITEM_UNIT, type GroupItem, type GroupItemMeasure
} from '../../../shared/groupTargets'
import type { GroupSetupSection } from '../setup/section'
import type { GroupTargets } from './GroupTargets'

type PlannedItem = {
  key: SetupKey
  kind: GroupItem['kind']
  bot: SetupKey
  /** The bot's channel, from the plan's bots. */
  channel: SetupKey
  title: string
  under?: SetupKey
  due?: string
  measure?: GroupItemMeasure
}
/** `own`: the channel the bot answers in, so whoever is there can hear what it reads. */
type PlannedView = { bot: SetupKey; own: SetupKey; channel: SetupKey }
export type TargetsPart = { items: PlannedItem[]; reads: PlannedView[] }

type Plan = Pick<GroupSetupPlan, 'channels' | 'bots'>

const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  description: 'Targets and tasks of the bots, for example a company target, a department target under it and a project task under that. They are kept on the owner\'s computer: people in the Group see only what a bot says of them.',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['key', 'kind', 'bot', 'title'],
        properties: {
          key: { type: 'string', description: 'A name for it in this plan.' },
          kind: { type: 'string', enum: ['target', 'task'] },
          bot: { type: 'string', description: 'The key of the bot that has to reach or do it.' },
          title: { type: 'string', maxLength: MAX_GROUP_ITEM_TITLE },
          under: { type: 'string', description: 'The key of the item it serves. A target can\'t be under a task.' },
          due: { type: 'string', description: 'Like 2027-03-31.' },
          measure: {
            type: 'object',
            additionalProperties: false,
            required: ['goal', 'unit'],
            properties: { goal: { type: 'number' }, now: { type: 'number', description: 'Where it stands today. Default 0.' }, unit: { type: 'string', maxLength: MAX_GROUP_ITEM_UNIT } }
          }
        }
      }
    },
    reads: {
      type: 'array',
      description: 'Lets a bot read the targets and tasks of a channel other than its own, for a summary. It can then tell them to everyone in its own channel.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['bot', 'channel'],
        properties: { bot: { type: 'string' }, channel: { type: 'string' } }
      }
    }
  }
}

function fields(value: unknown, what: string, required: string[], optional: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${what} must be an object.`)
  const given = value as Record<string, unknown>
  for (const key of required) if (given[key] === undefined) throw new Error(`${what} needs ${key}.`)
  for (const key of Object.keys(given)) if (!required.includes(key) && !optional.includes(key)) throw new Error(`${what} has no field ${key}.`)
  return given
}

function readItem(value: unknown, at: number, plan: Plan): PlannedItem {
  const what = `targets.items[${at}]`
  const { key, kind, bot, title, under, due, measure } = fields(value, what, ['key', 'kind', 'bot', 'title'], ['under', 'due', 'measure'])
  if (!isSetupKey(key)) throw new Error(`${what}.key must be lower case letters, digits and dashes, at most 40.`)
  if (kind !== 'target' && kind !== 'task') throw new Error(`${what}.kind must be target or task.`)
  const seat = plan.bots.find((one) => one.key === bot)
  if (!seat) throw new Error(`${what}.bot names no bot of this plan.`)
  if (!isGroupItemTitle(title)) throw new Error(`${what}.title must be one line of at most ${MAX_GROUP_ITEM_TITLE} characters.`)
  if (due !== undefined && !isGroupItemDue(due)) throw new Error(`${what}.due must be a day like 2027-03-31.`)
  let counted: GroupItemMeasure | undefined
  if (measure !== undefined) {
    const { goal, now = 0, unit } = fields(measure, `${what}.measure`, ['goal', 'unit'], ['now'])
    if (!isGroupItemNumber(goal) || !isGroupItemNumber(now) || !isGroupItemUnit(unit)) throw new Error(`${what}.measure needs numbers and a unit of at most ${MAX_GROUP_ITEM_UNIT} characters.`)
    counted = { goal, now, unit }
  }
  return {
    key, kind, bot: seat.key, channel: seat.channel, title,
    ...(under === undefined ? {} : { under: under as string }), ...(due === undefined ? {} : { due }), ...(counted ? { measure: counted } : {})
  }
}

/** Each `under` names another item, and following them up comes to an end. */
function checkTree(items: readonly PlannedItem[]): void {
  const byKey = new Map(items.map((item) => [item.key, item]))
  if (byKey.size !== items.length) throw new Error('targets.items has the same key twice.')
  for (const item of items) {
    const parent = item.under === undefined ? undefined : byKey.get(item.under)
    if (item.under !== undefined && !parent) throw new Error(`targets: ${item.key} is under ${JSON.stringify(item.under)}, which is no item of this plan.`)
    if (parent?.kind === 'task' && item.kind === 'target') throw new Error(`targets: ${item.key} is a target and can't be under the task ${parent.key}.`)
    const seen = new Set([item.key])
    for (let up = parent; up; up = up.under === undefined ? undefined : byKey.get(up.under)) {
      if (seen.has(up.key)) throw new Error(`targets: ${item.key} is under itself.`)
      seen.add(up.key)
    }
  }
}

const counted = (many: number) => `${many} ${many === 1 ? 'target or task' : 'targets and tasks'}`

/** The targets and tasks of a Group setup, and which bot may read those of another channel. */
export function createTargetsSection({ targets }: { targets: Pick<GroupTargets, 'setUp'> }): GroupSetupSection<TargetsPart> {
  return {
    id: 'targets',
    title: 'Targets and tasks',
    schema,
    read(part, plan) {
      const { items, reads = [] } = fields(part, 'targets', ['items'], ['reads'])
      if (!Array.isArray(items) || !Array.isArray(reads)) throw new Error('targets.items and targets.reads must be lists.')
      if (!items.length && !reads.length) throw new Error('targets is empty: leave it out.')
      const planned = items.map((item, at) => readItem(item, at, plan))
      checkTree(planned)
      const views = reads.map((value, at): PlannedView => {
        const { bot, channel } = fields(value, `targets.reads[${at}]`, ['bot', 'channel'])
        const seat = plan.bots.find((one) => one.key === bot)
        if (!seat) throw new Error(`targets.reads[${at}].bot names no bot of this plan.`)
        if (!plan.channels.some((one) => one.key === channel)) throw new Error(`targets.reads[${at}].channel names no channel of this plan.`)
        if (seat.channel === channel) throw new Error(`targets.reads[${at}]: a bot reads its own channel anyway.`)
        return { bot: seat.key, own: seat.channel, channel: channel as string }
      })
      if (new Set(views.map(({ bot, channel }) => `${bot} ${channel}`)).size !== views.length) throw new Error('targets.reads has the same line twice.')
      return { items: planned, reads: views }
    },
    lines({ items, reads }, names) {
      return [
        { text: 'Kept on this computer only. Others in the Group see just what a bot says about them.' },
        ...items.map(({ kind, bot, title, due, measure, under }) => ({
          text: `${kind === 'target' ? 'Target' : 'Task'} for ${names.bot(bot)}: ${title}` +
            (measure ? ` (${measure.now} of ${measure.goal} ${measure.unit})` : '') + (due ? `, by ${due}` : '') +
            (under === undefined ? '' : `, for “${items.find((item) => item.key === under)!.title}”`)
        })),
        { text: 'Your bots in this Group can update their own targets and tasks, and add tasks for themselves.', grants: true as const },
        ...reads.map(({ bot, own, channel }) => ({
          text: `${names.bot(bot)} can read all targets and tasks of ${names.channel(channel)}, also later ones, and tell them to everyone in ${names.channel(own)}.`,
          grants: true as const
        }))
      ]
    },
    steps({ items, reads }) {
      return [{
        // One step and one write, so a setup that stops never leaves half of them.
        id: 'keep',
        text: items.length ? `Save ${counted(items.length)}` : 'Save who can read targets and tasks',
        run: ({ account, groupId, memberId, opId, signal, still, botId, channelId }) => targets.setUp({
          account, groupId, memberId, opId,
          items: items.map(({ bot, channel, ...item }) => ({ ...item, botId: botId(bot), channelId: channelId(channel) })),
          views: reads.map(({ bot, own, channel }) => ({ botId: botId(bot), home: channelId(own), channelId: channelId(channel) }))
        }, () => !signal.aborted && still())
      }]
    }
  }
}
