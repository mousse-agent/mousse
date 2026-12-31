import { isDeepStrictEqual } from 'node:util'
import { powersOf, REPORTING_MAY, REPORTING_POWERS, validSeats, type ReportingPower, type ReportingSeat } from '../../../shared/groupReporting'
import type { SetupKey, SetupLine } from '../../../shared/groupSetup'
import { refusal } from '../bots/responderWire'
import type { GroupSetupSection, SetupNames } from '../setup/section'
import type { ReportingLines } from './ReportingLines'

/** The seats of a plan. Its keys stand where the IDs will be, so the same rules hold for both. */
export type ReportingPart = {
  seats: ReportingSeat[]
  /** The lines this takes the place of, exactly as they are now. Left out: there must be none. */
  before?: ReportingSeat[]
}

const seatList = (description: string) => ({
  type: 'array',
  minItems: 1,
  description,
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['bot'],
    properties: {
      bot: { type: 'string', description: 'The key of a bot in this plan. A bot has one place at most.' },
      reportsTo: { type: 'string', description: 'The key of the bot it reports to. Left out: it reports to the owner.' },
      powers: {
        type: 'array',
        items: { enum: [...REPORTING_POWERS] },
        description: 'What it may do without asking, and the most that any bot below it may. Needed for a bot that reports to the owner. Left out: all that its manager has.'
      }
    }
  }
})
const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['seats'],
  properties: {
    seats: seatList('Who reports to whom: each bot to the owner, or to another bot of this list.'),
    before: seatList('Only to change lines that are there: all of them, exactly as they are now, also for a bot that loses its place. The owner sees what changes.')
  }
}

type Bots = { key: SetupKey; channel: SetupKey }[]
const only = (value: unknown, keys: string[]): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key))

function read(part: unknown, bots: Bots): ReportingPart {
  if (!only(part, ['seats', 'before'])) throw new Error('reporting has only `seats` and `before`.')
  return { seats: readSeats(part.seats, bots), ...(part.before === undefined ? {} : { before: readSeats(part.before, bots) }) }
}

function readSeats(given: unknown, bots: Bots): ReportingSeat[] {
  if (!Array.isArray(given) || !given.length) throw new Error('reporting needs a list of seats.')
  const seats = given.map((one: unknown): ReportingSeat => {
    if (!only(one, ['bot', 'reportsTo', 'powers'])) throw new Error('A seat has only `bot`, `reportsTo` and `powers`.')
    const { reportsTo, powers } = one
    const bot = bots.find(({ key }) => key === one.bot)
    if (!bot) throw new Error(`No bot of this plan has the key ${JSON.stringify(one.bot)}.`)
    if (reportsTo !== undefined && typeof reportsTo !== 'string') throw new Error(`\`reportsTo\` of ${bot.key} must be the key of a bot.`)
    const may = Array.isArray(powers) ? REPORTING_POWERS.filter((power) => powers.includes(power)) : undefined
    // Fewer than were listed: one of them is unknown, or listed twice.
    if (powers !== undefined && (!Array.isArray(powers) || may?.length !== powers.length))
      throw new Error(`The powers of ${bot.key} can only be ${REPORTING_POWERS.join(', ')}, each once.`)
    return { botId: bot.key, channelId: bot.channel, ...(reportsTo === undefined ? {} : { reportsTo }), powers: may ?? 'inherit' }
  })
  if (!validSeats(seats))
    throw new Error('Each seat reports to the owner, with a list of powers, or to another bot of this list, and never in a circle. No bot may be listed twice.')
  return seats
}

/** One bot's place and what it may do by itself there, in the owner's words. */
function words(seats: ReportingSeat[], { botId, reportsTo }: ReportingSeat, names: SetupNames): { text: string; powers: ReportingPower[] } {
  const powers = [...powersOf({ seats }, botId)]
  const place = `${names.bot(botId)} reports to ${reportsTo === undefined ? 'you' : names.bot(reportsTo)}.`
  return { powers, text: `${place} ${powers.length ? `Without asking you, it may ${powers.map((power) => REPORTING_MAY[power]).join('; ')}.` : 'It does nothing without asking.'}` }
}

/** The same places with the same powers, in whatever order they were written. */
const same = (a: readonly ReportingSeat[], b: readonly ReportingSeat[]) => {
  const plain = (seats: readonly ReportingSeat[]) => new Map(seats.map((seat) => [seat.botId, { ...seat, powers: seat.powers === 'inherit' ? seat.powers : [...seat.powers].sort() }]))
  return isDeepStrictEqual(plain(a), plain(b))
}

export function createReportingSection({ reportingLines }: { reportingLines: Pick<ReportingLines, 'of' | 'version' | 'save'> }): GroupSetupSection<ReportingPart> {
  return {
    id: 'reporting',
    title: 'Who reports to whom',
    schema,
    read: (part, plan) => read(part, plan.bots),
    lines({ seats, before }, names) {
      const now = seats.map((seat): SetupLine => {
        const { text, powers } = words(seats, seat, names)
        const was = before?.find(({ botId }) => botId === seat.botId)
        const old = was && words(before!, was, names)
        // Another manager can direct it then, also when it may do nothing by itself.
        const more = powers.some((power) => !old?.powers.includes(power)) || (!!before && was?.reportsTo !== seat.reportsTo)
        return {
          text: !before ? text : !old ? `New: ${text}` : old.text === text ? `Stays: ${text}` : `Changes: ${text} Until now: ${old.text}`,
          ...(more ? { grants: true } : {})
        }
      })
      const gone = (before ?? []).filter(({ botId }) => !seats.some((seat) => seat.botId === botId))
      return [...now, ...gone.map((seat) => ({
        text: `Ends: ${words(before!, seat, names).text} It then asks no other bot by itself.`
      }))]
    },
    steps: (part) => [{
      id: 'lines',
      text: 'Set who reports to whom',
      async run(at) {
        const { groupId, memberId, account, opId } = at
        const here = (seats: ReportingSeat[]) => seats.map((seat): ReportingSeat => ({
          ...seat, botId: at.botId(seat.botId), channelId: at.channelId(seat.channelId),
          ...(seat.reportsTo === undefined ? {} : { reportsTo: at.botId(seat.reportsTo) })
        }))
        try {
          // A repeat of this very step answers from what is kept. Lines that are not the ones on this card are never
          // replaced: the version is one that can't be then.
          const version = reportingLines.version(groupId)
          const shown = same(reportingLines.of(groupId)?.seats ?? [], here(part.before ?? []))
          await reportingLines.save({ groupId, memberId, account, opId, seats: here(part.seats), expectedVersion: shown ? version : version + 1 }, () => !at.signal.aborted && at.still())
        } catch (error) {
          // The keyring can be locked for a while.
          if ((error as { code?: unknown } | null)?.code === 'storage_unavailable') throw refusal('cannot_check')
          throw error
        }
      }
    }]
  }
}
