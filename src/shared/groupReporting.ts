/**
 * Who reports to whom among one person's bots in a Group: a CEO, its departments and their projects. The owner approves
 * the lines as a whole. They only narrow what a bot does by itself: its place in a channel, who may ask it and the
 * owner's approvals are checked as without them. Types and rules only. Browser-safe.
 */
export const REPORTING_POWERS = [
  /** Give a task to a bot that reports to it. */
  'delegate',
  /** Set targets for a bot that reports to it. */
  'targets',
  /** Pass work on to a bot with the same manager. */
  'handoff',
  /** Plan its own check-ins and rollups. */
  'schedule',
  /** Start the tools its owner gave it. */
  'tools'
] as const
export type ReportingPower = (typeof REPORTING_POWERS)[number]
/** What the owner reads: "it may ...". */
export const REPORTING_MAY: Record<ReportingPower, string> = {
  delegate: 'give tasks to the bots that report to it',
  targets: 'set targets for the bots that report to it',
  handoff: 'pass work on to bots with the same manager',
  schedule: 'plan its own check-ins and rollups',
  tools: 'start the tools you gave it'
}

/** One bot's place. A bot has at most one, so its ID names it. */
export type ReportingSeat = {
  botId: string
  channelId: string
  kind: 'ceo' | 'department' | 'project'
  /** A department's CEO, a project's department. Absent for the CEO alone. */
  reportsTo?: string
  /** The CEO's list is the most the owner allows anybody here. `inherit`: all that its manager has. */
  powers: 'inherit' | ReportingPower[]
}
export type ReportingLines = {
  groupId: string
  /** The owner of every bot in it, as a member of the Group. */
  memberId: string
  /** Grows with each change the owner approved. */
  version: number
  seats: ReportingSeat[]
  /**
   * Bots that had a place and lost it. They ask no other bot by themselves until the owner gives them a place again:
   * taking the lines away never lets a bot do more than it could with them.
   */
  held?: string[]
}
/** What another of the owner's computers keeps of a Group. It can only hold a bot back here: it never gives one a power. */
export type ReportingCopy = { seats: ReportingSeat[]; held: string[] }
/** By bot, the only other bots it may start by a mention, as the Group's server holds it to. No entry: no limit. */
export type ReportingLimits = Record<string, string[]>
/** What holds each bot to its lines when it asks another one. */
export type ReportingBounds = {
  /** Another one after each change. An answer rests on it. */
  version: string
  lines?: ReportingLines
  /** The bots that one may ask by itself. Undefined: no line was ever set for it, and the Group's own rules are all. */
  mayAsk(botId: string): ReadonlySet<string> | undefined
}

export type ReportingAsk = {
  by: string
  power: ReportingPower
  /** Whom it is about: needed for `delegate`, `targets` and `handoff`, and refused for the others. */
  to?: string
}
export type ReportingDecision =
  | { do: 'go' }
  /** It may not do this by itself: the nearest manager that may, or the owner, decides. */
  | { do: 'escalate'; to: string | 'owner' }
  /** `away`: the bot is paused, or lost its place in the Group or its channel. */
  | { do: 'refuse'; code: 'no_seat' | 'not_in_line' | 'away' }

/** `ReportingLines.permit`: asked before a bot does something by itself. */
export interface ReportingAuthority {
  /** Rejects when it can't be checked now. Nothing is done then. */
  permit(ask: ReportingQuestion): Promise<ReportingPermit>
}
/**
 * `begun`: whose words began the turn that asks, as its caller proved it (`GroupTurnBegun`), and undefined when it did not.
 * It has to be said each time: only then the bot that made the Group for its owner (`groupCreator.ts`) has their say. For
 * every other bot it changes nothing.
 */
export type ReportingQuestion = ReportingAsk & { groupId: string; begun: { by: 'owner' | 'continued'; still(): boolean } | undefined }
/** The turns in which that bot has its owner's say here. One that goes on with another bot's result has not. */
export const CREATOR_TURNS: ReadonlySet<unknown> = new Set(['owner'])
/** What the say of the bot that made a Group covers here. Not `tools`, which reach outside the Group. */
export const CREATOR_POWERS: ReadonlySet<ReportingPower> = new Set(['delegate', 'targets', 'handoff', 'schedule'])
export type ReportingPermit = {
  decision: ReportingDecision
  version: number
  /** Asked again right before the effect: false once the lines or the signed-in account changed, or the owner's say it rests on ended. */
  still(): boolean
}

/** For a local window alone. It can see the lines and take them away. Nothing here can add to them. */
export type GroupReportingCalls = {
  /** Without `account` it is not known now whose Groups these are. `unreadable`: some are kept, and can't be opened. */
  'groups.reporting.read': [{ groupId: string }, { account?: string; lines?: ReportingLines; held?: string[]; /** Lines set on another of their computers hold bots here too. */ elsewhere?: true; /** Whether the Group's server holds older versions of Mousse to them: not yet, or it is too old for that. */ server?: 'waiting' | 'older'; unreadable?: true }]
  /** `version` is the one that was shown; left out for lines that can't be opened. Done already is done. */
  'groups.reporting.remove': [{ groupId: string; account: string; version?: number }, Record<string, never>]
}
export const GROUP_REPORTING_METHODS = [
  'groups.reporting.read', 'groups.reporting.remove'
] as const satisfies readonly (keyof GroupReportingCalls)[]

type Seats = Pick<ReportingLines, 'seats'>
const MANAGER = { department: 'ceo', project: 'department' } as const

export const seatOf = ({ seats }: Seats, botId: string): ReportingSeat | undefined => seats.find((seat) => seat.botId === botId)

/** Whether the seats make one complete line up to one CEO. No seats at all: the lines were taken away. */
export function validSeats(seats: readonly ReportingSeat[]): boolean {
  const byBot = new Map(seats.map((seat) => [seat.botId, seat]))
  if (byBot.size !== seats.length) return false
  if (seats.length && seats.filter(({ kind }) => kind === 'ceo').length !== 1) return false
  return seats.every(({ kind, reportsTo, powers }) => {
    if (powers !== 'inherit' && new Set(powers).size !== powers.length) return false
    if (kind === 'ceo') return reportsTo === undefined && powers !== 'inherit'
    return reportsTo !== undefined && byBot.get(reportsTo)?.kind === MANAGER[kind]
  })
}

/** Its managers, the nearest first. */
export function managersOf(lines: Seats, botId: string): ReportingSeat[] {
  const above: ReportingSeat[] = []
  let seat = seatOf(lines, botId)
  while (seat?.reportsTo) {
    seat = seatOf(lines, seat.reportsTo)
    if (!seat || above.includes(seat)) break
    above.push(seat)
  }
  return above
}

/** What a bot may do by itself: what it was given, as far as every manager above it has it too. */
export function powersOf(lines: Seats, botId: string): ReadonlySet<ReportingPower> {
  const seat = seatOf(lines, botId)
  const line = seat ? [seat, ...managersOf(lines, botId)] : []
  // Without a CEO at its end there is no owner's list to inherit from.
  if (line.at(-1)?.kind !== 'ceo') return new Set()
  return new Set(REPORTING_POWERS.filter((power) => line.every(({ powers }) => powers === 'inherit' || powers.includes(power))))
}

/** Who hears of what a bot can't settle: the nearest manager that can be reached, else the owner. Needs no power. */
export const escalateTo = (lines: Seats, botId: string, active: (botId: string) => boolean): string | 'owner' =>
  managersOf(lines, botId).find((seat) => active(seat.botId))?.botId ?? 'owner'

export function decideReporting(lines: Seats, { by, power, to }: ReportingAsk, active: (botId: string) => boolean): ReportingDecision {
  const seat = seatOf(lines, by)
  if (!seat) return { do: 'refuse', code: 'no_seat' }
  if (!active(by)) return { do: 'refuse', code: 'away' }
  if (power === 'schedule' || power === 'tools') {
    if (to !== undefined) return { do: 'refuse', code: 'not_in_line' }
  } else {
    const target = to === undefined ? undefined : seatOf(lines, to)
    if (!target) return { do: 'refuse', code: 'no_seat' }
    const inLine = power === 'handoff'
      ? target !== seat && seat.reportsTo !== undefined && target.reportsTo === seat.reportsTo
      : target.reportsTo === by
    if (!inLine) return { do: 'refuse', code: 'not_in_line' }
    if (!active(target.botId)) return { do: 'refuse', code: 'away' }
  }
  if (powersOf(lines, by).has(power)) return { do: 'go' }
  const manager = managersOf(lines, by).find(({ botId }) => active(botId) && powersOf(lines, botId).has(power))
  return { do: 'escalate', to: manager?.botId ?? 'owner' }
}

/**
 * What the owner approved on this computer decides for the bots it names. For any other bot the copies do, all of them
 * together: one with a place there can still go to its manager, and to nobody else. The server's limits narrow all of it.
 */
export function reportingBounds(lines: ReportingLines | undefined, copies: readonly ReportingCopy[] = [], version = String(lines?.version ?? 0), limits: ReportingLimits = {}): ReportingBounds {
  return {
    version,
    ...(lines ? { lines } : {}),
    mayAsk(botId) {
      const here = known(botId)
      const limit = Object.hasOwn(limits, botId) ? limits[botId] : undefined
      return limit ? new Set(here ? limit.filter((id) => here.has(id)) : limit) : here
    }
  }
  function known(botId: string): ReadonlySet<string> | undefined {
    if (lines && seatOf(lines, botId)) return mayAskInLine(lines, botId)
    if (lines?.held?.includes(botId)) return new Set()
    let may: ReadonlySet<string> | undefined
    for (const copy of copies) {
      const seat = seatOf(copy, botId)
      if (!seat && !copy.held.includes(botId)) continue
      const here = seat?.reportsTo && !copy.held.includes(botId) ? [seat.reportsTo] : []
      may = new Set(may ? here.filter((id) => may!.has(id)) : here)
    }
    return may
  }
}

/** The bots one may ask by itself: its manager, those it can give work to and those it can pass work on to. */
export function mayAskInLine(lines: Seats, botId: string): ReadonlySet<string> {
  const { reportsTo } = seatOf(lines, botId) ?? {}
  const powers = powersOf(lines, botId)
  return new Set(lines.seats.filter((seat) => seat.botId !== botId && (
    seat.botId === reportsTo ||
    (powers.has('delegate') && seat.reportsTo === botId) ||
    (powers.has('handoff') && reportsTo !== undefined && seat.reportsTo === reportsTo)
  )).map((seat) => seat.botId))
}
