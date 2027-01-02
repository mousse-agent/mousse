import type { SetupCheckin, SetupRollup } from '../../../shared/groupCheckins'
import { ROLLUP_SOURCES } from '../../../shared/groupRollups'
import { isGroupMessageText } from '../../../shared/groups'
import type { ScheduleTime } from '../../../shared/groupSchedules'
import { isSetupKey, type SetupBot, type SetupKey, type SetupLine } from '../../../shared/groupSetup'
import { refusal } from '../bots/responderWire'
import type { ChannelSchedules } from '../schedules/ChannelSchedules'
import { isPlainText } from '../setup/plan'
import { NOT_NOW, type GroupSetupSection, type SectionStep, type SetupNames } from '../setup/section'
import { validScheduleTime } from '../validation'

export interface CheckinsSectionDeps {
  schedules: Pick<ChannelSchedules, 'save' | 'saveRollup' | 'modelName'>
}

/** The part as read, with what its lines and steps need of the plan. */
type Read = {
  checkins: (SetupCheckin & { channel: SetupKey })[]
  rollups: (SetupRollup & { modelName: string })[]
}

const when = {
  type: 'object',
  additionalProperties: false,
  required: ['days', 'time', 'timeZone'],
  properties: {
    days: { type: 'array', minItems: 1, items: { type: 'integer', minimum: 0, maximum: 6 }, description: '0 is Sunday. Ascending, each once.' },
    time: { type: 'string', description: '24 hours, like 09:00.' },
    timeZone: { type: 'string', description: 'An IANA name, like Europe/Berlin.' }
  }
}
const key = { type: 'string', description: 'Lower case, digits and dashes. Names this one in the plan.' }
const schema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    checkins: {
      type: 'array',
      description: 'Questions Mousse asks a bot at set times, as the owner, in the channel that bot answers in.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['key', 'bot', 'text', 'when'],
        properties: { key, bot: { type: 'string', description: 'The key of a bot in this plan.' }, text: { type: 'string', description: 'The question, without the bot’s name.' }, when }
      }
    },
    rollups: {
      type: 'array',
      description: 'Summaries of channels, posted at set times in the channel they report to. Everyone in `to` must be in every channel of `from`. Set the upper one later than the ones below it.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['key', 'from', 'to', 'model', 'when'],
        properties: {
          key,
          from: { type: 'array', minItems: 1, maxItems: ROLLUP_SOURCES, items: { type: 'string' }, description: 'Keys of the channels summed up.' },
          to: { type: 'string', description: 'The key of the channel that gets the summary.' },
          model: {
            type: 'object',
            additionalProperties: false,
            required: ['instanceId', 'model'],
            properties: { instanceId: { type: 'string' }, model: { type: 'string' } }
          },
          when
        }
      }
    }
  }
}

function only(value: unknown, keys: readonly string[], what: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).every((one) => keys.includes(one)))
    throw new Error(`${what} can only have ${keys.join(', ')}.`)
}
function listOf(value: unknown, what: string): unknown[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error(`\`${what}\` must be a list.`)
  return value
}
function named(value: unknown, seen: Set<string>): SetupKey {
  if (!isSetupKey(value)) throw new Error('Each check-in and rollup needs a `key` of lower case letters, digits and dashes.')
  if (seen.has(value)) throw new Error(`Two check-ins or rollups have the key ${value}.`)
  seen.add(value)
  return value
}
function timeOf(value: unknown, of: string): ScheduleTime {
  if (!validScheduleTime(value)) throw new Error(`\`when\` of ${of} needs days (0 to 6, ascending), a time like 09:00 and an IANA time zone.`)
  return { days: [...value.days], time: value.time, timeZone: value.timeZone }
}

/** Whether a channel's summary would come back to it: each of `to`'s own sources, and theirs, must lead away from it. */
function loops(rollups: readonly Pick<SetupRollup, 'from' | 'to'>[]): boolean {
  return rollups.some(({ to }) => {
    const below = new Set([to])
    for (const channel of below)
      for (const { from } of rollups.filter((one) => one.to === channel))
        for (const source of from) {
          if (source === to) return true
          below.add(source)
        }
    return false
  })
}

function read(part: unknown, plan: { channels: readonly { key: SetupKey }[]; bots: readonly SetupBot[] }, schedules: CheckinsSectionDeps['schedules']): Read {
  only(part, ['checkins', 'rollups'], 'checkins')
  const seen = new Set<string>()
  const channel = (value: unknown, of: string) => {
    const found = plan.channels.find((one) => one.key === value)
    if (!found) throw new Error(`${of} names the channel ${JSON.stringify(value)}, which this plan does not have.`)
    return found.key
  }
  const checkins = listOf(part.checkins, 'checkins').map((one): Read['checkins'][number] => {
    only(one, ['key', 'bot', 'text', 'when'], 'A check-in')
    const name = named(one.key, seen)
    const bot = plan.bots.find((each) => each.key === one.bot)
    if (!bot) throw new Error(`${name} names the bot ${JSON.stringify(one.bot)}, which this plan does not have.`)
    const text = typeof one.text === 'string' ? one.text.trim() : ''
    if (!isGroupMessageText(text)) throw new Error(`The \`text\` of ${name} is empty or too long.`)
    // It is shown on the card as the owner's own words: nothing in it may be hidden there.
    if (!isPlainText(text)) throw new Error(`The \`text\` of ${name} must be plain text.`)
    return { key: name, bot: bot.key, channel: bot.channel, text, when: timeOf(one.when, name) }
  })
  const rollups = listOf(part.rollups, 'rollups').map((one): Read['rollups'][number] => {
    only(one, ['key', 'from', 'to', 'model', 'when'], 'A rollup')
    const name = named(one.key, seen)
    const to = channel(one.to, name)
    const from = listOf(one.from, 'from').map((source) => channel(source, name))
    if (!from.length || from.length > ROLLUP_SOURCES || new Set(from).size !== from.length)
      throw new Error(`\`from\` of ${name} needs 1 to ${ROLLUP_SOURCES} channels, each once.`)
    only(one.model, ['instanceId', 'model'], `The model of ${name}`)
    const { instanceId, model: id } = one.model
    const modelName = typeof instanceId === 'string' && typeof id === 'string' ? schedules.modelName({ instanceId, model: id }) : undefined
    if (modelName === undefined) throw new Error(`The model of ${name} can’t be used for summaries on this computer.`)
    return { key: name, from, to, model: { instanceId: instanceId as string, model: id as string }, modelName, when: timeOf(one.when, name) }
  })
  if (!checkins.length && !rollups.length) throw new Error('checkins needs at least one check-in or rollup.')
  if (loops(rollups)) throw new Error('The rollups lead in a circle. A channel can’t get back what was summed up from it.')
  return { checkins, rollups }
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
function timeText({ days, time, timeZone }: ScheduleTime): string {
  const on = days.length === 7 ? 'Every day' : String(days) === '1,2,3,4,5' ? 'Monday to Friday' : days.map((day) => DAYS[day]).join(', ')
  return `${on} at ${time} (${timeZone})`
}

/** A yes that ended and a keyring that is locked say nothing about the schedule itself: the owner can try again. */
const AGAIN = new Set<unknown>(['withdrawn', 'unprotected', 'storage_unavailable'])
async function scheduled(save: Promise<unknown>): Promise<void> {
  try {
    await save
  } catch (error) {
    throw AGAIN.has((error as { code?: unknown } | null)?.code) ? refusal('cannot_check') : error
  }
}

/** Everything here posts as the owner again and again, so every line is one that `grants`. */
export function createCheckinsSection({ schedules }: CheckinsSectionDeps): GroupSetupSection<Read> {
  const channels = (keys: readonly SetupKey[], names: SetupNames) => keys.map((one) => `#${names.channel(one)}`).join(', ')
  const section: GroupSetupSection<Read> = {
    id: 'checkins',
    title: 'Check-ins and summaries',
    schema,
    read: (part: unknown, plan) => read(part, plan, schedules),
    lines: ({ checkins, rollups }, names): SetupLine[] => [
      ...checkins.map(({ bot, channel, text, when }): SetupLine => ({
        text: `${timeText(when)}, Mousse asks ${names.bot(bot)} in #${names.channel(channel)} as your message: “${text}”`, grants: true
      })),
      ...rollups.map(({ from, to, modelName, when }): SetupLine => ({
        text: `${timeText(when)}, Mousse posts a summary of ${channels(from, names)} in #${names.channel(to)} as your message. ` +
          `Everyone who reads #${names.channel(to)}, now or later, can read it. The messages go to ${modelName}, on your account.`,
        grants: true
      }))
    ],
    steps: ({ checkins, rollups }, names): SectionStep[] => [
      ...checkins.map(({ key: name, bot, channel, text, when }): SectionStep => ({
        id: `checkin:${name}`,
        text: `Schedule the check-in with ${names.bot(bot)}`,
        async run({ groupId, memberId, account, opId, still, channelId, botId }) {
          await scheduled(schedules.save({ groupId, channelId: channelId(channel), memberId, account, opId, botId: botId(bot), text, when }, still))
        }
      })),
      ...rollups.map(({ key: name, from, to, model: route, when }): SectionStep => ({
        id: `rollup:${name}`,
        text: `Schedule the summary for #${names.channel(to)}`,
        async run({ groupId, memberId, account, opId, still, channelId }) {
          await scheduled(schedules.saveRollup({ groupId, channelId: channelId(to), memberId, account, opId, from: from.map((one) => channelId(one)), ...route, when }, still))
        }
      }))
    ],
    asleep: ({ rollups }, names, now, done) => now.sums ? [] : rollups.filter((one) => done.has(`rollup:${one.key}`)).map(({ to }) => ({
      text: `The summary for #${names.channel(to)} isn’t posted right now. ${NOT_NOW} Channel info shows its schedule.`
    })),
    offering({ sums }, fresh, done = new Set()) {
      if (sums) return section
      const { rollups: _, ...properties } = schema.properties
      const given = ({ key: name }: Read['rollups'][number]) => done.has(`rollup:${name}`)
      const possible = (part: Read): Read => ({ checkins: part.checkins, rollups: part.rollups.filter(given) })
      return {
        ...section,
        schema: { ...schema, properties },
        read(part, plan) {
          const all = read(part, plan, schedules)
          if (fresh && all.rollups.length) throw new Error('Summaries of other channels don’t work here yet. Leave out rollups.')
          return all
        },
        lines: (part, names) => [
          ...section.lines(possible(part), names),
          ...part.rollups.filter((one) => !given(one)).map(({ from, to }): SetupLine => ({
            text: `Left out: no summary of ${channels(from, names)} is posted in #${names.channel(to)}. That doesn’t work with this version of Mousse or this Group’s server yet.`
          }))
        ],
        steps: (part, names) => section.steps(possible(part), names)
      }
    }
  }
  return section
}
