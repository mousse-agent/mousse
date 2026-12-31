import { powersOf, REPORTING_POWERS, seatOf, validSeats, type ReportingPower, type ReportingSeat } from '../../../shared/groupReporting'
import type { SetupKey } from '../../../shared/groupSetup'
import { refusal } from '../bots/responderWire'
import type { GroupSetupSection } from '../setup/section'
import type { ReportingLines } from './ReportingLines'

/** The seats of a plan. Its keys stand where the IDs will be, so the same rules hold for both. */
export type ReportingPart = { seats: ReportingSeat[] }

const MAY: Record<ReportingPower, string> = {
  delegate: 'give tasks to the bots that report to it',
  targets: 'set targets for the bots that report to it',
  handoff: 'pass work on to bots with the same manager',
  schedule: 'plan its own check-ins and rollups',
  tools: 'start the tools you gave it'
}
const KIND = { ceo: 'CEO', department: 'Department', project: 'Project' } as const

const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['seats'],
  properties: {
    seats: {
      type: 'array',
      minItems: 1,
      description: 'Who reports to whom. Exactly one ceo; each department reports to it, and each project to a department.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['bot', 'kind'],
        properties: {
          bot: { type: 'string', description: 'The key of a bot in this plan. A bot has one place at most.' },
          kind: { enum: ['ceo', 'department', 'project'] },
          reportsTo: { type: 'string', description: 'The key of its manager. Left out for the ceo only.' },
          powers: {
            type: 'array',
            items: { enum: [...REPORTING_POWERS] },
            description: 'What it may do without asking. Needed for the ceo, whose list is the most anybody here gets. Left out: all that its manager has.'
          }
        }
      }
    }
  }
}

function read(part: unknown, bots: { key: SetupKey; channel: SetupKey }[]): ReportingPart {
  const only = (value: unknown, keys: string[]): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key))
  if (!only(part, ['seats']) || !Array.isArray(part.seats) || !part.seats.length) throw new Error('reporting needs `seats`, a list with at least the ceo.')
  const seats = part.seats.map((one: unknown): ReportingSeat => {
    if (!only(one, ['bot', 'kind', 'reportsTo', 'powers'])) throw new Error('A seat has only `bot`, `kind`, `reportsTo` and `powers`.')
    const { kind, reportsTo, powers } = one
    const bot = bots.find(({ key }) => key === one.bot)
    if (!bot) throw new Error(`No bot of this plan has the key ${JSON.stringify(one.bot)}.`)
    if (kind !== 'ceo' && kind !== 'department' && kind !== 'project') throw new Error(`The kind of ${bot.key} must be ceo, department or project.`)
    if (reportsTo !== undefined && typeof reportsTo !== 'string') throw new Error(`\`reportsTo\` of ${bot.key} must be the key of a bot.`)
    const given = Array.isArray(powers) ? REPORTING_POWERS.filter((power) => powers.includes(power)) : undefined
    // Fewer than were listed: one of them is unknown, or listed twice.
    if (powers !== undefined && (!Array.isArray(powers) || given?.length !== powers.length))
      throw new Error(`The powers of ${bot.key} can only be ${REPORTING_POWERS.join(', ')}, each once.`)
    return { botId: bot.key, channelId: bot.channel, kind, ...(reportsTo === undefined ? {} : { reportsTo }), powers: given ?? 'inherit' }
  })
  if (!validSeats(seats))
    throw new Error('The seats need exactly one ceo with a list of powers and no manager, departments that report to it, and projects that report to a department. No bot may be listed twice.')
  return { seats }
}

export function createReportingSection({ reportingLines }: { reportingLines: Pick<ReportingLines, 'of' | 'version' | 'save'> }): GroupSetupSection<ReportingPart> {
  return {
    id: 'reporting',
    title: 'Who reports to whom',
    schema,
    read: (part, plan) => read(part, plan.bots),
    lines: (part, names) => part.seats.map(({ botId, kind, reportsTo }) => {
      const powers = [...powersOf(part, botId)]
      const place = `${KIND[kind]}: ${names.bot(botId)} reports to ${reportsTo === undefined ? 'you' : names.bot(reportsTo)}.`
      return powers.length
        ? { text: `${place} Without asking you, it may ${powers.map((power) => MAY[power]).join('; ')}.`, grants: true }
        : { text: `${place} It does nothing without asking.` }
    }),
    steps: (part) => [{
      id: 'lines',
      text: 'Set who reports to whom',
      async run(at) {
        const { groupId, memberId, account, opId } = at
        const seats = part.seats.map((seat): ReportingSeat => ({
          ...seat, botId: at.botId(seat.botId), channelId: at.channelId(seat.channelId),
          ...(seat.reportsTo === undefined ? {} : { reportsTo: at.botId(seatOf(part, seat.reportsTo)!.botId) })
        }))
        try {
          // A repeat of this very step answers from what is kept. Lines from another plan were not on this card, so they
          // are never replaced: 0 is an old version then.
          const expectedVersion = reportingLines.of(groupId) ? 0 : reportingLines.version(groupId)
          await reportingLines.save({ groupId, memberId, account, opId, seats, expectedVersion }, () => !at.signal.aborted && at.still())
        } catch (error) {
          // The keyring can be locked for a while.
          if ((error as { code?: unknown } | null)?.code === 'storage_unavailable') throw refusal('cannot_check')
          throw error
        }
      }
    }]
  }
}
