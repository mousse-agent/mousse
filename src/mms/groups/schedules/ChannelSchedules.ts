import { createHash } from 'node:crypto'
import { CHANNEL_SCHEDULE_REFUSED, type ChannelSchedule, type ChannelScheduleCalls, type ChannelScheduleChange, type SchedulePlace, type ScheduleTime } from '../../../shared/groupSchedules'
import type { ResponderModel } from '../../../shared/groupResponders'
import type { RollupCalls, RollupSchedule, RollupScheduleChange } from '../../../shared/groupRollups'
import { GROUP_SEND_PASSING, isGroupMessageText } from '../../../shared/groups'
import { parseSimpleCron } from '../../../shared/scheduleLabel'
import type { JobSchedule, ScheduledJob, ScheduledJobChannel } from '../../../shared/types'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { createSecretCodec, type SecretCodec } from '../../providers/secretCodec'
import { computeNextRun } from '../../scheduled/computeNextRun'
import type { ChannelRunResult, ScheduledChannelRunner, ScheduledJobService } from '../../scheduled/ScheduledJobService'
import type { GroupService } from '../GroupService'
import type { ScheduledRollups } from '../rollups/ScheduledRollups'

export interface ChannelSchedulesDeps {
  groups: Pick<GroupService, 'call' | 'capabilities'>
  jobs: ScheduledJobService['channels']
  /** Whose Groups the client holds now (`ManagedHosted.groupsOwner`). Undefined while that can't be told. */
  owner: () => string | undefined
  /** The Group's verified rights (`GroupService.responderRights`). It throws when they can't be checked. */
  rights: (groupId: string) => Promise<{
    still(): boolean
    call(method: 'groups.rights.read', input: Record<string, unknown>): Promise<Record<string, unknown>>
  }>
  /** Writes what a schedule without a bot posts. */
  rollups?: Pick<ScheduledRollups, 'offers' | 'words' | 'sent' | 'forget' | 'stop'>
  codec?: () => SecretCodec
}

/** What the OS vault keeps closed (`ScheduledJobChannel.sealed`). */
type Kept = { v: 1; channelId: string; memberId: string } & (Asks | Posts)
/** Asks a bot. */
type Asks = { botId: string; text: string; rollup?: undefined }
/** Posts a rollup of the channel, which mentions nobody. */
type Posts = { rollup: ResponderModel; botId?: undefined; text?: undefined }
type Asked = SchedulePlace & { botId?: string }
/** The names a message uses, as the Group has them now. */
type Names = { channel: string; owner: string; bot: string }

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
/** How often one occurrence is tried again after its Group could not be reached. */
const TRIES = 5
/** Reads of a Group that changes meanwhile. */
const READS = 3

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
export const scheduledMessage = (botName: string, text: string) => `@${botName} ${text}\n\n(Scheduled message)`

/**
 * The schedules of Group channels, kept as jobs of the one scheduler (`ScheduledJobService.channels`).
 *
 * - A run posts its owner's own message in that one channel, which mentions one bot of theirs, or is a rollup of the
 *   channel (`ScheduledRollups`) and mentions nobody. It gives nobody a right:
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

  constructor(private readonly deps: ChannelSchedulesDeps) {}

  // ---------- its owner's window ----------

  async list(place: SchedulePlace): Promise<ChannelScheduleCalls['groups.schedules.list'][1]> {
    const account = this.mine()
    const schedules = this.listed(account, place).flatMap(({ kept, ...shown }): ChannelSchedule[] =>
      kept.rollup ? [] : [{ ...shown, botId: kept.botId, text: kept.text }])
    return { account, schedules }
  }

  /** The schedules that post a rollup, which `list` leaves out. */
  async listRollups(place: SchedulePlace): Promise<RollupCalls['groups.rollups.schedules'][1]> {
    const account = this.mine()
    const schedules = this.listed(account, place).flatMap(({ kept, ...shown }): RollupSchedule[] =>
      kept.rollup ? [{ ...shown, ...kept.rollup }] : [])
    return { account, schedules }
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
        ...(job.lastRunAt ? { lastAt: job.lastRunAt } : {}),
        ...(job.botSkip ? { skipped: job.botSkip } : {})
      }]
    })
  }

  /** Makes a schedule, or changes one. A paused one stays paused. */
  async save(change: ChannelScheduleChange): Promise<{ id: string }> {
    const { account, botId, text } = change
    this.mine(account)
    const { bot } = await this.checked(change, () => this.owner() === account)
    if (!isGroupMessageText(scheduledMessage(bot, text))) throw refusal('invalid_params')
    return this.keep(change, { botId, text })
  }

  /** The same for a schedule that posts a rollup. */
  async saveRollup(change: RollupScheduleChange): Promise<{ id: string }> {
    const { account, instanceId, model } = change
    this.mine(account)
    if (!this.deps.rollups?.offers({ instanceId, model })) throw new Refused('skipped', NO_MODEL)
    await this.checked(change, () => this.owner() === account)
    return this.keep(change, { rollup: { instanceId, model } })
  }

  private keep({ groupId, channelId, memberId, account, when, ...change }: Omit<ChannelScheduleChange, 'botId' | 'text'>, what: Asks | Posts): { id: string } {
    // Another account can have signed in while the Group was read.
    this.mine(account)
    const channel: ScheduledJobChannel = { groupId, account, sealed: this.seal({ v: 1, channelId, memberId, ...what }) }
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
    this.deps.rollups?.forget(id)
  }

  /** Mousse is closing. */
  stop(): void {
    this.deps.rollups?.stop()
  }

  // ---------- a run ----------

  async run({ jobId, channel, at, still }: Parameters<ScheduledChannelRunner['run']>[0]): Promise<ChannelRunResult> {
    const account = this.owner()
    if (!account) return { kind: 'waiting' }
    if (account !== channel.account) return { kind: 'skipped', reason: 'You were signed in as someone else.' }
    const kept = this.open(channel)
    if (!kept) return { kind: 'skipped', reason: 'Secure storage on this computer could not open it.' }
    const live = () => still() && this.owner() === account
    const { groupId } = channel
    const { channelId, botId } = kept
    try {
      const place = { ...kept, groupId }
      const text = await this.words(jobId, at, place, account, await this.checked(place, live), live)
      if (text === undefined) return this.done(jobId, { kind: 'nothing' })
      // Writing a rollup takes a while: whether it may be posted is read again now that it is there.
      if (kept.rollup) await this.checked(place, live)
      if (!isGroupMessageText(text)) return { kind: 'ended', reason: 'Its message is too long now.' }
      const recoverable = (await this.deps.groups.capabilities()).includes('groups.send.recoverable')
      // After an account change the Groups are sent to only by who listed them since.
      const { signal } = new AbortController()
      await this.deps.groups.call('groups.list', {}, signal, true, { still: live })
      await this.deps.groups.call('groups.send', {
        groupId, channelId, clientMessageId: digest('channel-schedule', jobId, at).slice(0, 32), text, mentions: botId ? [botId] : [],
        ...(recoverable ? { createdAt: Date.parse(at) } : {})
      }, signal, true, { still: live })
      return this.posted(jobId, at, kept)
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
      if (code === 'withdrawn') return { kind: 'waiting' }
      if (code === 'access_denied' || code === 'not_found') return this.done(jobId, { kind: 'ended', reason: LOST })
      if (code === 'model_unavailable') return this.done(jobId, { kind: 'skipped', reason: NO_MODEL })
      if (code === 'model_failed') return this.done(jobId, { kind: 'skipped', reason: 'Its model did not answer.' })
      if (code === 'unprotected' || code === 'storage_unavailable') return this.done(jobId, { kind: 'skipped', reason: 'Secure storage on this computer was not available.' })
      if (GROUP_SEND_PASSING.has(code) || code === 'cannot_check' || code === 'stale_generation') return this.later(jobId, at)
      console.warn('[groups] a scheduled message was refused', { code })
      return this.done(jobId, { kind: 'skipped', reason: 'The Group did not take the message.' })
    }
  }

  /** What this run posts, if anything. Whether it may, and that it posts once, is decided around it. */
  private async words(jobId: string, at: string, place: Kept & { groupId: string }, account: string, names: Names, still: () => boolean): Promise<string | undefined> {
    if (!place.rollup) return scheduledMessage(names.bot, place.text)
    const { groupId, channelId, memberId, rollup } = place
    const { rollups } = this.deps
    if (!rollups) throw refusal('model_unavailable')
    const words = await rollups.words(jobId, at, { groupId, channelId, memberId, account, ...rollup }, names, still)
    return 'text' in words ? words.text : undefined
  }

  private posted(jobId: string, at: string, kept: Kept): ChannelRunResult {
    try {
      if (kept.rollup) this.deps.rollups?.sent(jobId, at)
    } catch {
      // The next one covers the same messages again.
      console.warn('[groups] how far a rollup came could not be saved')
    }
    return this.done(jobId, { kind: 'sent' })
  }

  private later(jobId: string, at: string): ChannelRunResult {
    const before = this.tried.get(jobId)
    const times = before?.at === at ? before.times + 1 : 1
    if (times >= TRIES) return this.done(jobId, { kind: 'skipped', reason: 'The Group could not be reached.' })
    this.tried.set(jobId, { at, times })
    return { kind: 'waiting' }
  }

  private done(jobId: string, result: ChannelRunResult): ChannelRunResult {
    this.tried.delete(jobId)
    return result
  }

  /**
   * Whether the owner can post in this channel now, and ask this bot there, read from the Group. The bot's answer is not
   * decided here: it checks each question itself.
   */
  private async checked({ groupId, channelId, memberId, botId }: Asked, still: () => boolean): Promise<Names> {
    const { groups } = this.deps
    for (let read = 0; read < READS; read++) {
      const info = await groups.call('groups.info', { groupId }, undefined, false, { still })
      const channel = await groups.call('groups.channels.info', { groupId, channelId }, undefined, false, { still })
      if (info.revision !== channel.revision) continue
      if (info.myMemberId !== memberId || !channel.memberIds.includes(memberId)) throw new Refused('ended', LOST)
      const names = { channel: channel.name, owner: info.members.find((one) => one.memberId === memberId)?.name ?? 'its sender' }
      if (botId === undefined) {
        if (channel.adminsOnly && info.role === 'member') throw new Refused('skipped', 'Only admins can post in this channel.')
        if (!still()) throw refusal('withdrawn')
        return { ...names, bot: '' }
      }
      const bot = info.bots.find((one) => one.botId === botId)
      if (!bot || bot.ownerMemberId !== memberId) throw new Refused('ended', 'Its bot is no longer in this Group.')
      if (!channel.isGeneral && !channel.botIds.includes(botId)) throw new Refused('ended', 'Its bot is no longer in this channel.')
      if (bot.inactive) throw new Refused('skipped', 'Its bot was inactive.')
      if (channel.adminsOnly) throw new Refused('skipped', 'Only admins can post in this channel.')
      const authority = await this.deps.rights(groupId)
      const rights = await authority.call('groups.rights.read', { groupId, botId })
      if (!authority.still()) continue
      if (rights.groupId !== groupId || rights.botId !== botId || typeof rights.set !== 'boolean') throw refusal('cannot_check')
      if (rights.personal !== true && !rights.set) throw new Refused('skipped', 'Nobody may ask this bot yet.')
      if (!still()) throw refusal('withdrawn')
      return { ...names, bot: bot.name }
    }
    throw refusal('unavailable')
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
      return kept?.v === 1 && [kept.channelId, kept.memberId, ...what].every((part) => typeof part === 'string') ? kept : undefined
    } catch {
      return undefined
    }
  }
}

/** Each save seals the words anew, so this changes with every edit. */
function revisionOf(job: ScheduledJob & { channel: ScheduledJobChannel }): string {
  return digest(job.channel.sealed, JSON.stringify(job.schedule)).slice(0, 32)
}
