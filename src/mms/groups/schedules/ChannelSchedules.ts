import { createHash } from 'node:crypto'
import { CHANNEL_SCHEDULE_REFUSED, type ChannelSchedule, type ChannelScheduleCalls, type ChannelScheduleChange, type SchedulePlace, type ScheduleTime } from '../../../shared/groupSchedules'
import { GROUP_SEND_PASSING, isGroupMessageText } from '../../../shared/groups'
import { parseSimpleCron } from '../../../shared/scheduleLabel'
import type { JobSchedule, ScheduledJob, ScheduledJobChannel } from '../../../shared/types'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { createSecretCodec, type SecretCodec } from '../../providers/secretCodec'
import { computeNextRun } from '../../scheduled/computeNextRun'
import type { ChannelRunResult, ScheduledChannelRunner, ScheduledJobService } from '../../scheduled/ScheduledJobService'
import type { GroupService } from '../GroupService'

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
  codec?: () => SecretCodec
}

/** What the OS vault keeps closed (`ScheduledJobChannel.sealed`). */
type Kept = { v: 1; channelId: string; memberId: string; botId: string; text: string }
type Asked = SchedulePlace & { botId: string }

const refusal = (code: string) => new DomainRpcError(code, 'Group request could not be completed')
const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code
const digest = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

/** The channel can't take the message: not for now, or (`ended`) until its owner looks at it. The window shows the reason. */
class Refused extends DomainRpcError {
  constructor(readonly kind: 'skipped' | 'ended', reason: string) {
    super(CHANNEL_SCHEDULE_REFUSED, reason)
  }
}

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
 * - A run posts its owner's own message in that one channel, which mentions one bot of theirs. It gives nobody a right:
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
    const schedules = this.jobsOf(account, place.groupId).flatMap((job): ChannelSchedule[] => {
      const kept = this.open(job.channel)
      const when = timeOf(job.schedule)
      if (!kept || !when || kept.channelId !== place.channelId || kept.memberId !== place.memberId) return []
      const paused = !job.enabled
      return [{
        id: job.id,
        revision: revisionOf(job),
        botId: kept.botId,
        text: kept.text,
        when,
        paused,
        ...(paused && job.pausedReason ? { pausedReason: job.pausedReason } : {}),
        ...(!paused && job.nextRunAt ? { nextAt: job.nextRunAt } : {}),
        ...(job.lastRunAt ? { lastAt: job.lastRunAt } : {}),
        ...(job.botSkip ? { skipped: job.botSkip } : {})
      }]
    })
    return { account, schedules }
  }

  /** Makes a schedule, or changes one. A paused one stays paused. */
  async save(change: ChannelScheduleChange): Promise<{ id: string }> {
    const { groupId, channelId, memberId, account, botId, text, when } = change
    this.mine(account)
    const name = await this.checked(change, () => this.owner() === account)
    if (!isGroupMessageText(scheduledMessage(name, text))) throw refusal('invalid_params')
    // Another account can have signed in while the Group was read.
    this.mine(account)
    const channel: ScheduledJobChannel = { groupId, account, sealed: this.seal({ v: 1, channelId, memberId, botId, text }) }
    const schedule = scheduleOf(when)
    if (!change.change) {
      const id = `channel-${digest(account, groupId, channelId, memberId, change.opId).slice(0, 32)}`
      this.deps.jobs.create({ name: 'Group channel schedule', prompt: 'Group channel schedule', schedule, threadId: NO_THREAD, starter: 'local', channel }, id)
      return { id }
    }
    const { id, revision } = change.change
    const job = this.find(change, id)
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
    this.deps.jobs.remove(this.find(input, input.id).id)
    this.tried.delete(input.id)
    return {}
  }

  /** This profile left or deleted that Group: its schedules go, whichever account's they are. */
  left(groupId: string): void {
    for (const job of this.deps.jobs.list()) {
      if (job.channel?.groupId !== groupId) continue
      this.deps.jobs.remove(job.id)
      this.tried.delete(job.id)
    }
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
      const text = await this.words(kept, await this.checked({ ...kept, groupId }, live))
      if (!isGroupMessageText(text)) return { kind: 'ended', reason: 'Its message is too long now.' }
      const recoverable = (await this.deps.groups.capabilities()).includes('groups.send.recoverable')
      // After an account change the Groups are sent to only by who listed them since.
      const { signal } = new AbortController()
      await this.deps.groups.call('groups.list', {}, signal, true, { still: live })
      await this.deps.groups.call('groups.send', {
        groupId, channelId, clientMessageId: digest('channel-schedule', jobId, at).slice(0, 32), text, mentions: [botId],
        ...(recoverable ? { createdAt: Date.parse(at) } : {})
      }, signal, true, { still: live })
      return this.done(jobId, { kind: 'sent' })
    } catch (error) {
      if (error instanceof Refused) return this.done(jobId, { kind: error.kind, reason: error.message })
      const code = codeOf(error)
      // An earlier try of this occurrence arrived, with the words the schedule or its bot's name had then.
      if (code === 'id_conflict') return this.done(jobId, { kind: 'sent' })
      // Paused, changed, deleted, signed out or closing: nothing was written, and whoever did that decides what is next.
      if (code === 'withdrawn') return { kind: 'waiting' }
      if (code === 'access_denied' || code === 'not_found') return this.done(jobId, { kind: 'ended', reason: LOST })
      if (GROUP_SEND_PASSING.has(code) || code === 'cannot_check' || code === 'stale_generation') return this.later(jobId, at)
      console.warn('[groups] a scheduled message was refused', { code })
      return this.done(jobId, { kind: 'skipped', reason: 'The Group did not take the message.' })
    }
  }

  /** What this run posts. Whether it may, and that it posts once, is decided around it. */
  private async words(kept: Kept, botName: string): Promise<string> {
    return scheduledMessage(botName, kept.text)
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
   * Whether the owner can ask this bot in this channel now, read from the Group. Returns the bot's name there. Its answer
   * is not decided here: the bot checks each question itself.
   */
  private async checked({ groupId, channelId, memberId, botId }: Asked, still: () => boolean): Promise<string> {
    const { groups } = this.deps
    for (let read = 0; read < READS; read++) {
      const info = await groups.call('groups.info', { groupId }, undefined, false, { still })
      const channel = await groups.call('groups.channels.info', { groupId, channelId }, undefined, false, { still })
      if (info.revision !== channel.revision) continue
      if (info.myMemberId !== memberId || !channel.memberIds.includes(memberId)) throw new Refused('ended', LOST)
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
      return bot.name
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
      return kept?.v === 1 && [kept.channelId, kept.memberId, kept.botId, kept.text].every((part) => typeof part === 'string') ? kept : undefined
    } catch {
      return undefined
    }
  }
}

/** Each save seals the words anew, so this changes with every edit. */
function revisionOf(job: ScheduledJob & { channel: ScheduledJobChannel }): string {
  return digest(job.channel.sealed, JSON.stringify(job.schedule)).slice(0, 32)
}
