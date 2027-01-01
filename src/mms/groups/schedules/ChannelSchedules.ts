import { createHash } from 'node:crypto'
import { CHANNEL_SCHEDULE_REFUSED, type ChannelSchedule, type ChannelScheduleCalls, type ChannelScheduleChange, type SchedulePlace, type ScheduleTime } from '../../../shared/groupSchedules'
import type { ResponderModel } from '../../../shared/groupResponders'
import type { RollupCalls, RollupSchedule, RollupScheduleChange } from '../../../shared/groupRollups'
import { GROUP_SEND_PASSING, isGroupMessageText, type ChannelInfo, type GroupInfo } from '../../../shared/groups'
import { parseSimpleCron } from '../../../shared/scheduleLabel'
import type { JobSchedule, ScheduledJob, ScheduledJobChannel } from '../../../shared/types'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { createSecretCodec, type SecretCodec } from '../../providers/secretCodec'
import { computeNextRun } from '../../scheduled/computeNextRun'
import type { ChannelRunResult, ScheduledChannelRunner, ScheduledJobService } from '../../scheduled/ScheduledJobService'
import type { GroupService } from '../GroupService'
import type { RollupNames, ScheduledRollups } from '../rollups/ScheduledRollups'

export interface ChannelSchedulesDeps {
  groups: Pick<GroupService, 'call' | 'capabilities' | 'offersIn'>
  jobs: ScheduledJobService['channels']
  /** Whose Groups the client holds now (`ManagedHosted.groupsOwner`). Undefined while that can't be told. */
  owner: () => string | undefined
  /** The Group's verified rights (`GroupService.responderRights`). It throws when they can't be checked. */
  rights: (groupId: string) => Promise<{
    still(): boolean
    call(method: 'groups.rights.read', input: Record<string, unknown>): Promise<Record<string, unknown>>
  }>
  /** Writes what a schedule without a bot posts. */
  rollups?: Pick<ScheduledRollups, 'offers' | 'name' | 'words' | 'sent' | 'forget' | 'stop'>
  /**
   * Whether somebody who is not in a channel may read it all the same, by a right the owner gave. Without it, or while it
   * can't tell, only a channel's own people may.
   */
  mayRead?: (at: { groupId: string; channelId: string; memberId: string }) => Promise<boolean>
  /** `SUMS_OTHERS_ON`, but for tests. */
  sumsOthers?: boolean
  /** Whether a bot of this computer listens there (`GroupResponders.listensAt`). `no`: also one that another computer runs. */
  listens?: (groupId: string, seat: { botId: string; channelId: string }) => 'yes' | 'no' | 'later'
  codec?: () => SecretCodec
  now?: () => number
}

/**
 * Summaries of other channels are off. A client and a server that could hold them to their readers turn nothing on by
 * themselves. What was saved stays, posts nothing and says so.
 */
const SUMS_OTHERS_ON: boolean = false

/** What the OS vault keeps closed (`ScheduledJobChannel.sealed`). */
type Kept = { v: 1 | 2; channelId: string; memberId: string } & (Asks | Posts)
/** Asks a bot. */
type Asks = { botId: string; text: string; rollup?: undefined }
/**
 * Posts a rollup, which mentions nobody: of the channel, or of the others in `from`. The latter is kept as `v: 2`: a build
 * that knows no `from` can't open it and posts nothing, instead of a summary of the wrong channel.
 */
type Posts = { rollup: ResponderModel & { from?: string[] }; botId?: undefined; text?: undefined }
type Asked = SchedulePlace & { botId?: string; rollup?: { from?: string[] } }
/** The names a message uses, as the Group has them now. */
/** `revision`: the Group's, at which all of it was checked. */
type Names = RollupNames & { bot: string; revision: string }

const refusal = (code: string) => new DomainRpcError(code, 'Group request could not be completed')
const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code
const digest = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

/** The channel can't take the message: not for now, or (`ended`) until its owner looks at it. The window shows the reason. */
class Refused extends DomainRpcError {
  constructor(readonly kind: 'skipped' | 'ended', reason: string) {
    super(CHANNEL_SCHEDULE_REFUSED, reason)
  }
}

const NO_MODEL = 'Its model can’t be used on this computer now.'
const LOST = 'You can no longer post in this channel.'
const LOST_SOURCE = 'You can no longer read a channel it sums up.'
/** Why a run ended is kept outside the vault, so it never names a channel. */
const NOT_FOR_ALL = 'Not everyone who reads this channel can read every channel it sums up.'
const NOT_GUARDED = 'Summaries of other channels don’t work with this version of Mousse or this Group’s server yet.'
const GROUP_NOT_GUARDED = 'This Group’s server can’t take summaries of other channels yet.'
const LOOP = 'These channels would sum each other up without end.'
/**
 * How long a question is held for its bot. After a start of Mousse a bot answers only what is asked once it listens, and
 * the scheduler can be faster. Then it is posted all the same: people there read it too.
 */
export const HOLD_MS = 2 * 60_000
/** How often one occurrence is tried again after its Group could not be reached. */
const TRIES = 5
/** Reads of a Group that changes meanwhile. */
const READS = 3
/** What a read of the rights ends with when the Group changed under it. The next one can hold. */
const CHANGED = new Set<unknown>(['cannot_check', 'unavailable', 'withdrawn', 'stale_generation'])

/**
 * The thread a channel's job names, which no thread ever has. This build never reads it. A build that knows no
 * `channel` finds the thread gone and pauses the job, instead of giving its prompt to an agent.
 */
const NO_THREAD = 'group-channel-schedule'

const scheduleOf = ({ days, time, timeZone }: ScheduleTime): JobSchedule => {
  const [hour, minute] = time.split(':').map(Number)
  return { kind: 'cron', expr: `${minute} ${hour} * * ${days.length === 7 ? '*' : days.join(',')}`, timeZone }
}

function timeOf({ expr, timeZone }: JobSchedule): ScheduleTime | undefined {
  const cron = parseSimpleCron(expr)
  if (cron?.kind !== 'days' || !timeZone) return undefined
  const two = (n: number) => String(n).padStart(2, '0')
  return { days: cron.days === 'all' ? [0, 1, 2, 3, 4, 5, 6] : cron.days, time: `${two(cron.hour)}:${two(cron.minute)}`, timeZone }
}

/** The message as the channel gets it. It says that nobody typed it just now. */
const SCHEDULED = '\n\n(Scheduled message)'
export const scheduledMessage = (botName: string, text: string) => `@${botName} ${text}${SCHEDULED}`
/** Which schedule asked something, and the version of it that did. */
export type AskedBy = { id: string; revision: string }

/**
 * The schedules of Group channels, kept as jobs of the one scheduler (`ScheduledJobService.channels`).
 *
 * - A run posts its owner's own message in that one channel, which mentions one bot of theirs, or is a rollup of the
 *   channel, or of others for its readers (`ScheduledRollups`), and mentions nobody. It gives nobody a right:
 *   the Group's server takes the message, and the bot its question, only as if the owner had typed it.
 * - The account, the owner's and the bot's place in the channel, and whether the Group lets the bot answer are read again
 *   at each run. One that is lost pauses the schedule, and only its owner resumes it.
 * - The message's ID is made from the schedule and the time it was due. Posted again after a lost answer or a restart,
 *   the Group's client knows it and posts nothing.
 * - A Group that can't be reached is tried again when something says that it may work, or at the schedule's next time.
 */
export class ChannelSchedules implements ScheduledChannelRunner {
  /** By job, how often the occurrence due at `at` could not reach its Group. */
  private readonly tried = new Map<string, { at: string; times: number }>()

  /** By job, the occurrence that is held for its bot. `over`: it was held long enough. */
  private readonly held = new Map<string, { at: string; over: boolean; timer?: NodeJS.Timeout }>()
  /** Since when a bot here can have listened. */
  private readonly began: number

  constructor(private readonly deps: ChannelSchedulesDeps) {
    this.began = this.now()
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  // ---------- its owner's window ----------

  async list(place: SchedulePlace): Promise<ChannelScheduleCalls['groups.schedules.list'][1]> {
    const account = this.mine()
    const schedules = this.listed(account, place).flatMap(({ kept, ...shown }): ChannelSchedule[] =>
      kept.rollup ? [] : [{ ...shown, botId: kept.botId, text: kept.text }])
    return { account, schedules }
  }

  /**
   * The schedule of this owner that asked that bot these words there. Undefined: they do not look like a schedule's.
   * `unknown`: they do, and no running one has them now.
   */
  asking({ groupId, channelId, botId, text }: { groupId: string; channelId: string; botId: string; text: string }): AskedBy | 'unknown' | undefined {
    if (!text.endsWith(SCHEDULED)) return undefined
    const job = this.jobsOf(this.mine(), groupId).find((one) => {
      const kept = one.enabled ? this.open(one.channel) : undefined
      return kept?.channelId === channelId && kept.botId === botId && text.startsWith('@') && text.endsWith(` ${kept.text}${SCHEDULED}`)
    })
    return job ? { id: job.id, revision: revisionOf(job) } : 'unknown'
  }

  /** Whether that schedule still runs and nobody changed it. Asks nobody. */
  stands(groupId: string, { id, revision }: AskedBy): boolean {
    return this.jobsOf(this.mine(), groupId).some((job) => job.id === id && job.enabled && revisionOf(job) === revision)
  }

  /** The schedules that post a rollup, which `list` leaves out. */
  async listRollups(place: SchedulePlace): Promise<RollupCalls['groups.rollups.schedules'][1]> {
    const account = this.mine()
    const schedules = this.listed(account, place).flatMap(({ kept, ...shown }): RollupSchedule[] =>
      kept.rollup ? [{ ...shown, ...kept.rollup }] : [])
    // Not known counts as no.
    const others = await this.others(place.groupId, false).catch(() => false)
    return { account, schedules, ...(others ? { others } : {}) }
  }

  /**
   * Whether a summary of other channels can be posted in that Group only to who was checked. Rejects while that can't be told;
   * `waits`: a run or a setup's step then goes on at the next word that it may. Without a Group none can.
   */
  async others(groupId: string | undefined, waits: boolean): Promise<boolean> {
    if (!(this.deps.sumsOthers ?? SUMS_OTHERS_ON)) return false
    return this.deps.groups.offersIn(groupId, 'groups.send.guarded', waits)
  }

  private listed(account: string, place: SchedulePlace) {
    return this.jobsOf(account, place.groupId).flatMap((job): (Omit<ChannelSchedule, 'botId' | 'text'> & { kept: Kept })[] => {
      const kept = this.open(job.channel)
      const when = timeOf(job.schedule)
      if (!kept || !when || kept.channelId !== place.channelId || kept.memberId !== place.memberId) return []
      const paused = !job.enabled
      return [{
        kept,
        id: job.id,
        revision: revisionOf(job),
        when,
        paused,
        ...(paused && job.pausedReason ? { pausedReason: job.pausedReason } : {}),
        ...(!paused && job.nextRunAt ? { nextAt: job.nextRunAt } : {}),
        ...(job.lastRunAt ? { lastAt: job.lastRunAt, ...(job.lastUnsure ? { lastUnsure: true as const } : {}) } : {}),
        ...(job.botSkip ? { skipped: job.botSkip } : {})
      }]
    })
  }

  /** Makes a schedule, or changes one. A paused one stays paused. `wanted`: whether the owner's yes to it still holds. */
  async save(change: ChannelScheduleChange, wanted: () => boolean = () => true): Promise<{ id: string }> {
    const { account, botId, text } = change
    this.mine(account)
    const { bot } = await this.checked(change, () => this.owner() === account && wanted())
    if (!isGroupMessageText(scheduledMessage(bot, text))) throw refusal('invalid_params')
    return this.keep(change, { botId, text })
  }

  /** The same for a schedule that posts a rollup. */
  async saveRollup(change: RollupScheduleChange, wanted: () => boolean = () => true): Promise<{ id: string }> {
    const { account, instanceId, model, from, ...rest } = change
    this.mine(account)
    if (!this.deps.rollups?.offers({ instanceId, model })) throw new Refused('skipped', NO_MODEL)
    if (from && !(await this.others(change.groupId, true))) throw new Refused('skipped', NOT_GUARDED)
    const rollup = { instanceId, model, ...(from ? { from } : {}) }
    await this.checked({ ...change, rollup }, () => this.owner() === account && wanted())
    if (from && this.loops(change, from)) throw new Refused('skipped', LOOP)
    return this.keep({ ...rest, account }, { rollup })
  }

  /** The name for people of a model that can write a rollup here now. */
  modelName(route: ResponderModel): string | undefined {
    return this.deps.rollups?.name(route)
  }

  /** Whether what is posted in this channel would come back to it through this account's other schedules. */
  private loops({ account, groupId, channelId, change }: RollupScheduleChange, from: string[]): boolean {
    const goesTo = new Map<string, string[]>()
    for (const job of this.jobsOf(account, groupId)) {
      const kept = job.id === change?.id ? undefined : this.open(job.channel)
      for (const source of kept?.rollup?.from ?? []) goesTo.set(source, [...(goesTo.get(source) ?? []), kept!.channelId])
    }
    const reached = new Set([channelId])
    for (const channel of reached) for (const next of goesTo.get(channel) ?? []) reached.add(next)
    return from.some((source) => reached.has(source))
  }

  private keep({ groupId, channelId, memberId, account, when, ...change }: Omit<ChannelScheduleChange, 'botId' | 'text'>, what: Asks | Posts): { id: string } {
    // Another account can have signed in while the Group was read.
    this.mine(account)
    const channel: ScheduledJobChannel = { groupId, account, sealed: this.seal({ v: what.rollup?.from ? 2 : 1, channelId, memberId, ...what }) }
    const schedule = scheduleOf(when)
    if (!change.change) {
      const id = `channel-${digest(account, groupId, channelId, memberId, change.opId).slice(0, 32)}`
      this.deps.jobs.create({ name: 'Group channel schedule', prompt: 'Group channel schedule', schedule, threadId: NO_THREAD, starter: 'local', channel }, id)
      return { id }
    }
    const { id, revision } = change.change
    const job = this.find({ groupId, channelId, memberId, account }, id)
    // A question never becomes a rollup, nor the other way round: each is changed where it is listed.
    if (!!this.open(job.channel)?.rollup !== !!what.rollup) throw refusal('not_found')
    if (revisionOf(job) !== revision) throw refusal('stale_revision')
    // The same times keep the run that is due. Other times start from now.
    const moved = JSON.stringify(schedule) !== JSON.stringify(job.schedule)
    if (!this.deps.jobs.update(id, { channel, schedule, ...(moved && job.enabled ? { nextRunAt: computeNextRun(schedule) } : {}) })) throw refusal('not_found')
    return { id }
  }

  /** Pausing works offline too. Resuming checks first what a run would check, so it says at once when it can't work. */
  async pause(input: ChannelScheduleCalls['groups.schedules.pause'][0]): Promise<Record<string, never>> {
    this.mine(input.account)
    const kept = this.open(this.find(input, input.id).channel)
    if (!kept) throw refusal('not_found')
    if (!input.paused) {
      await this.checked({ ...kept, groupId: input.groupId }, () => this.owner() === input.account)
      this.mine(input.account)
    }
    const { jobs } = this.deps
    if (!(input.paused ? jobs.pause(input.id) : jobs.resume(input.id, 'local'))) throw refusal('not_found')
    if (input.paused) this.unhold(input.id)
    return {}
  }

  async remove(input: ChannelScheduleCalls['groups.schedules.remove'][0]): Promise<Record<string, never>> {
    this.mine(input.account)
    this.drop(this.find(input, input.id).id)
    return {}
  }

  /** This profile left or deleted that Group: its schedules go, whichever account's they are. */
  left(groupId: string): void {
    for (const job of this.deps.jobs.list()) {
      if (job.channel?.groupId !== groupId) continue
      this.drop(job.id)
    }
  }

  private drop(id: string): void {
    this.deps.jobs.remove(id)
    this.tried.delete(id)
    this.unhold(id)
    this.deps.rollups?.forget(id)
  }

  /** Mousse is closing. */
  stop(): void {
    for (const id of [...this.held.keys()]) this.unhold(id)
    this.deps.rollups?.stop()
  }

  // ---------- a run ----------

  /** Whether an occurrence still waits for its bot. `GroupResponders` tells when that bot listens. Only the timer ends the wait: the clock can be set back or forward meanwhile. */
  private holds(jobId: string, groupId: string, at: string): boolean {
    const before = this.held.get(jobId)
    if (before?.at === at) return !before.over
    this.unhold(jobId)
    const hold: { at: string; over: boolean; timer?: NodeJS.Timeout } = { at, over: false }
    hold.timer = setTimeout(() => {
      hold.over = true
      this.deps.jobs.ready(groupId)
    }, HOLD_MS)
    hold.timer.unref()
    this.held.set(jobId, hold)
    return true
  }

  private unhold(jobId: string): void {
    clearTimeout(this.held.get(jobId)?.timer)
    this.held.delete(jobId)
  }

  async run({ jobId, channel, at, still }: Parameters<ScheduledChannelRunner['run']>[0]): Promise<ChannelRunResult> {
    const account = this.owner()
    if (!account) return this.waits('no_account')
    if (account !== channel.account) return { kind: 'skipped', reason: 'You were signed in as someone else.' }
    const kept = this.open(channel)
    if (!kept) return { kind: 'skipped', reason: 'Secure storage on this computer could not open it.' }
    const live = () => still() && this.owner() === account
    const { groupId } = channel
    const { channelId, botId } = kept
    const listens = () => (botId ? this.deps.listens?.(groupId, { botId, channelId }) : undefined)
    if (listens() === 'later' && this.holds(jobId, groupId, at)) return this.waits('bot_not_listening')
    try {
      const place = { ...kept, groupId }
      const capabilities = await this.deps.groups.capabilities()
      const from = kept.rollup?.from
      // What was read elsewhere may reach only those who were checked. Without that promise nothing is read at all.
      if (from && !(await this.others(groupId, true))) throw new Refused('skipped', NOT_GUARDED)
      const names = await this.checked(place, live)
      const words = await this.words(jobId, at, place, account, names, live)
      if ('nothing' in words) return this.done(jobId, { kind: 'nothing' })
      const recoverable = capabilities.includes('groups.send.recoverable')
      // After an account change the Groups are sent to only by who listed them since.
      const { signal } = new AbortController()
      await this.deps.groups.call('groups.list', {}, signal, true, { still: live })
      for (let left = READS; ; left--) {
        // Writing a rollup takes a while: whether it may be posted is read again now that it is there. What is read of other
        // channels after this goes out only if the Group is still as it was here (`expectedRevision`).
        const now = kept.rollup ? await this.checked(place, live) : names
        const { text } = words
        if (!isGroupMessageText(text)) return this.done(jobId, { kind: 'ended', reason: 'Its message is too long now.' })
        // From when it listens on, a bot answers all that is posted, each once.
        const heard = listens()
        try {
          const receipt = await this.deps.groups.call('groups.send', {
            groupId, channelId, clientMessageId: digest('channel-schedule', jobId, at).slice(0, 32), text, mentions: botId ? [botId] : [],
            ...(recoverable ? { createdAt: Date.parse(at) } : {}),
            ...(from ? { expectedRevision: now.revision } : {})
          }, signal, true, { still: live })
          // An earlier start of Mousse posted it, and the bot of this one answers nothing from before it listened.
          const before = heard === 'yes' && receipt?.committed !== undefined && receipt.committed < this.began
          return this.posted(jobId, at, kept, heard === 'later' || before)
        } catch (error) {
          // The Group changed after it was checked, and took nothing. All of it is checked again, for the same message.
          if (!from || codeOf(error) !== 'stale_revision' || left <= 1) throw error
        }
      }
    } catch (error) {
      if (error instanceof Refused) return this.done(jobId, { kind: error.kind, reason: error.message })
      const code = codeOf(error)
      if (code === 'id_conflict') {
        // An earlier try of this occurrence arrived, with the words the schedule or its bot's name had then.
        if (!kept.rollup) return this.posted(jobId, at, kept)
        // A rollup is sent again with its saved words, so these are others: the saved ones were lost. Which messages the
        // earlier one covered is not known, and nothing says that these were taken. The next one covers them.
        return this.done(jobId, { kind: 'skipped', reason: 'Another summary was already made for this time.' })
      }
      // Paused, changed, deleted, signed out or closing: nothing was written, and whoever did that decides what is next.
      if (code === 'withdrawn' && !live()) return this.waits('withdrawn')
      if (code === 'access_denied' || code === 'not_found') return this.done(jobId, { kind: 'ended', reason: LOST })
      if (code === 'model_unavailable') return this.done(jobId, { kind: 'skipped', reason: NO_MODEL })
      if (code === 'model_failed') return this.done(jobId, { kind: 'skipped', reason: 'Its model did not answer.' })
      if (code === 'unprotected' || code === 'storage_unavailable') return this.done(jobId, { kind: 'skipped', reason: 'Secure storage on this computer was not available.' })
      if (code === 'unsupported' && kept.rollup?.from) return this.done(jobId, { kind: 'skipped', reason: GROUP_NOT_GUARDED })
      if (GROUP_SEND_PASSING.has(code) || code === 'cannot_check' || code === 'withdrawn' || code === 'stale_revision' || code === 'stale_generation') return this.later(jobId, at, code)
      console.warn('[groups] a scheduled message was refused', { code })
      return this.done(jobId, { kind: 'skipped', reason: 'The Group did not take the message.' })
    }
  }

  /** What this run posts, if anything. Whether it may, and that it posts once, is decided around it. */
  private async words(jobId: string, at: string, place: Kept & { groupId: string }, account: string, names: Names, still: () => boolean): ReturnType<ScheduledRollups['words']> {
    if (!place.rollup) return { text: scheduledMessage(names.bot, place.text) }
    const { groupId, channelId, memberId, rollup } = place
    const { rollups } = this.deps
    if (!rollups) throw refusal('model_unavailable')
    return rollups.words(jobId, at, { groupId, channelId, memberId, account, ...rollup }, names, still)
  }

  private posted(jobId: string, at: string, kept: Kept, unsure = false): ChannelRunResult {
    try {
      if (kept.rollup) this.deps.rollups?.sent(jobId, at)
    } catch {
      // The next one covers the same messages again.
      console.warn('[groups] how far a rollup came could not be saved')
    }
    return this.done(jobId, { kind: 'sent', ...(unsure ? { unsure: true as const } : {}) })
  }

  /** Goes on at the next word that it may, or at its next time. The log has the code alone: nothing of the Group, its people or the words. */
  private waits(code: string): ChannelRunResult {
    console.warn('[groups] a schedule waits', { code })
    return { kind: 'waiting' }
  }

  private later(jobId: string, at: string, code: unknown): ChannelRunResult {
    const before = this.tried.get(jobId)
    const times = before?.at === at ? before.times + 1 : 1
    if (times >= TRIES) return this.done(jobId, { kind: 'skipped', reason: 'The Group could not be reached.' })
    this.tried.set(jobId, { at, times })
    return this.waits(typeof code === 'string' ? code : 'unknown')
  }

  private done(jobId: string, result: ChannelRunResult): ChannelRunResult {
    this.tried.delete(jobId)
    this.unhold(jobId)
    return result
  }

  /**
   * Whether the owner can post in this channel now, and ask this bot there, read from the Group. The bot's answer is not
   * decided here: it checks each question itself.
   */
  private async checked({ groupId, channelId, memberId, botId, rollup }: Asked, still: () => boolean): Promise<Names> {
    const { groups } = this.deps
    for (let read = 0; read < READS; read++) {
      const info = await groups.call('groups.info', { groupId }, undefined, false, { still })
      const channel = await groups.call('groups.channels.info', { groupId, channelId }, undefined, false, { still })
      if (info.revision !== channel.revision) continue
      if (info.myMemberId !== memberId || !channel.memberIds.includes(memberId)) throw new Refused('ended', LOST)
      const names = {
        channel: channel.name, owner: info.members.find((one) => one.memberId === memberId)?.name ?? 'its sender',
        revision: info.revision
      }
      if (botId === undefined) {
        if (channel.adminsOnly && info.role === 'member') throw new Refused('skipped', 'Only admins can post in this channel.')
        if (rollup?.from && !(await this.readable(info, channel, rollup.from, still))) continue
        if (!still()) throw refusal('withdrawn')
        return { ...names, bot: '' }
      }
      const bot = info.bots.find((one) => one.botId === botId)
      if (!bot || bot.ownerMemberId !== memberId) throw new Refused('ended', 'Its bot is no longer in this Group.')
      if (!channel.isGeneral && !channel.botIds.includes(botId)) throw new Refused('ended', 'Its bot is no longer in this channel.')
      if (bot.inactive) throw new Refused('skipped', 'Its bot was inactive.')
      if (channel.adminsOnly) throw new Refused('skipped', 'Only admins can post in this channel.')
      let rights: Record<string, unknown>
      try {
        const authority = await this.deps.rights(groupId)
        rights = await authority.call('groups.rights.read', { groupId, botId })
        if (!authority.still()) continue
      } catch (error) {
        if (read + 1 < READS && still() && CHANGED.has(codeOf(error))) continue
        throw error
      }
      if (rights.groupId !== groupId || rights.botId !== botId || typeof rights.set !== 'boolean') throw refusal('cannot_check')
      if (rights.personal !== true && !rights.set) throw new Refused('skipped', 'Nobody may ask this bot yet.')
      if (!still()) throw refusal('withdrawn')
      return { ...names, bot: bot.name }
    }
    throw refusal('unavailable')
  }

  /**
   * Throws unless everyone who reads `channel` may read each of `from` too, as may the owner of a bot in it, on whose
   * computer that bot reads. False when the Group changed meanwhile, so that it is read again.
   */
  private async readable(info: GroupInfo, channel: ChannelInfo, from: string[], still: () => boolean): Promise<boolean> {
    const { groupId } = info
    const ownerOf = new Map(info.bots.filter((bot) => !bot.inactive).map((bot) => [bot.botId, bot.ownerMemberId]))
    const owners = channel.botIds.map((botId) => ownerOf.get(botId)).filter((one) => one !== undefined)
    const readers = new Set([...channel.memberIds, ...owners])
    for (const channelId of from) {
      const source = await this.deps.groups.call('groups.channels.info', { groupId, channelId }, undefined, false, { still }).catch((error: unknown) => {
        if (codeOf(error) === 'access_denied' || codeOf(error) === 'not_found') throw new Refused('ended', LOST_SOURCE)
        throw error
      })
      if (source.revision !== info.revision) return false
      // The owner reads it as its member: a right to read it does not make this computer able to.
      if (!source.memberIds.includes(info.myMemberId)) throw new Refused('ended', LOST_SOURCE)
      const inside = new Set(source.memberIds)
      for (const memberId of readers) {
        if (inside.has(memberId)) continue
        const allowed = await this.deps.mayRead?.({ groupId, channelId, memberId }).catch(() => false)
        if (allowed !== true) throw new Refused('ended', NOT_FOR_ALL)
      }
    }
    return true
  }

  // ---------- what is kept ----------

  private owner(): string | undefined {
    try {
      return this.deps.owner()
    } catch {
      return undefined
    }
  }

  private mine(asked?: string): string {
    const account = this.owner()
    if (!account) throw refusal('unavailable')
    if (asked !== undefined && asked !== account) throw refusal('stale_revision')
    return account
  }

  private jobsOf(account: string, groupId: string) {
    return this.deps.jobs.list().filter((job): job is ScheduledJob & { channel: ScheduledJobChannel } =>
      job.channel?.groupId === groupId && job.channel.account === account)
  }

  /** This account's schedule of exactly this channel. An ID from another place finds nothing. */
  private find({ groupId, channelId, memberId, account }: SchedulePlace & { account: string }, id: string) {
    const job = this.jobsOf(account, groupId).find((one) => one.id === id)
    const kept = job && this.open(job.channel)
    if (!job || !kept || kept.channelId !== channelId || kept.memberId !== memberId) throw refusal('not_found')
    return job
  }

  private vault(): SecretCodec | undefined {
    try {
      const codec = (this.deps.codec ?? createSecretCodec)()
      return codec.osProtected?.() ? codec : undefined
    } catch {
      return undefined
    }
  }

  private seal(kept: Kept): string {
    const sealed = this.vault()?.encrypt(JSON.stringify(kept))
    if (!sealed) throw refusal('unprotected')
    return sealed.toString('base64')
  }

  private open(channel: ScheduledJobChannel): Kept | undefined {
    try {
      const kept = JSON.parse(this.vault()?.decrypt(Buffer.from(channel.sealed, 'base64')) ?? 'null') as Kept | null
      const what = kept?.rollup ? [kept.rollup.instanceId, kept.rollup.model] : [kept?.botId, kept?.text]
      const from = kept?.rollup?.from
      if (from !== undefined && !(Array.isArray(from) && from.length)) return undefined
      return kept?.v === (from ? 2 : 1) && [kept.channelId, kept.memberId, ...what, ...(from ?? [])].every((part) => typeof part === 'string') ? kept : undefined
    } catch {
      return undefined
    }
  }
}

/** Each save seals the words anew, so this changes with every edit. */
function revisionOf(job: ScheduledJob & { channel: ScheduledJobChannel }): string {
  return digest(job.channel.sealed, JSON.stringify(job.schedule)).slice(0, 32)
}
