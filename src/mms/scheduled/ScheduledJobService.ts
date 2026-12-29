import type { Starter } from '../../shared/access'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'events'
import { clockTime } from '../bots/chat/projection'
import type { ProjectManager } from '../data/ProjectManager'
import type { ThreadDataStore } from '../data/ThreadDataStore'
import { tellMeOf, type SchedulerStatus, type ScheduledJob, type ScheduledJobChannel, type ScheduledMissedRuns, type ScheduledOccurrenceResult, type ScheduledRunAgent, type ScheduledWebhookDelivery, type ThreadEventKind } from '../../shared/types'
import { occurrenceOutcome, tellMeNotifies, type RunEndState, type ScheduledRunEnded } from '../../shared/automations'
import type { InboxRunState, RunLevel } from '../../shared/automationInbox'
import { missingKeyText } from '../../shared/automationKeys'
import { join } from 'node:path'
import { TERMINAL_RUN_STATUSES } from '../run/types'
import { computeNextRun, CRON_SEARCH_YEARS, isSilentOutput, latestDue } from './computeNextRun'
import { FileLockBusyError, tryAcquireTickLock } from './fileLock'
import { OwnedWorkBarrier, type OwnedWorkEntry } from '../execution/OwnedWorkBarrier'
import {
  ScheduledJobStore,
  MISSED_GRACE_MS,
  TICKER_INTERVAL_MS,
  recordTickerHeartbeat,
  readTickerHeartbeat,
  occurrenceResultOfRun,
  type ScheduledRunDetails,
  type SchedulerDowntime,
  starterOfOccurrence
} from './ScheduledJobStore'
import type { BackgroundWorkflowTurnResult, ScheduledJobIngress } from '../platform/MmsWorkflowChat'
import { hasPlaceholders, renderPrompt } from './promptPlaceholders'
import { requestRefusal } from '../../shared/requestTrigger'
import { eventNouns, threadEventsOfOccurrence } from '../../shared/threadEvents'
import { isWorkflowPrompt } from '../../shared/jobMode'

/** Runs one tick starts at most; a catch-up after downtime follows over the next ticks instead of in one second. */
const MAX_STARTS_PER_TICK = 30
/** How soon the next tick follows a tick that left due jobs behind. */
const CATCH_UP_DELAY_MS = 10_000

export interface ScheduledJobRunner {
  runIsolated(prompt: string, ingress?: ScheduledJobIngress): Promise<BackgroundWorkflowTurnResult>
}

/**
 * Runs a bot's occurrence in the bot's run lane (`BotEngine.runScheduledOccurrence`): it starts the bot's run, or says
 * why the occurrence is skipped (the bot is paused, its last run of this schedule still waits), or that the bots are not
 * ready yet (the occurrence stays due).
 */
export interface ScheduledBotRunner {
  /** Save a schedule edit and retire stale approval rows before edit observers run. */
  editSchedule?(botId: string, save: () => ScheduledJob | null): ScheduledJob | null
  /** The run already inserted for this claim, before a crash interrupted the hand-over. */
  findOccurrence(input: { botId: string; scheduleId: string; occurrenceKey: string }): { activationId: string; occurrenceAt: string } | { messageId: string; occurrenceAt: string } | { kind: 'skipped'; reason: string } | undefined
  runOccurrence(input: { jobId: string; starter: Starter; botId: string; scheduleId: string; prompt: string; say?: string; ownerAsked?: boolean; ownerBegan?: true; occurrenceAt: string; occurrenceKey?: string; missed?: ScheduledMissedRuns; now: Date; model?: string; pick?: NonNullable<ScheduledJob['bot']>['pick'] }):
    | { kind: 'checked'; failure?: string }
    | { kind: 'said'; messageId: string }
    | { kind: 'started'; activationId: string }
    | { kind: 'skipped'; reason: string }
    | { kind: 'not_ready' }
}

/**
 * How a Group channel's occurrence ended: posted, with `nothing` to post, not posted this time and why, no longer possible so that it is paused
 * with why, or not possible yet (`waiting`): the occurrence stays due until `ScheduledJobService.channels.ready`.
 */
export type ChannelRunResult = { kind: 'sent' | 'nothing' } | { kind: 'skipped' | 'ended'; reason: string } | { kind: 'waiting' }

/** Runs a Group channel's occurrence (`ChannelSchedules.run`). */
export interface ScheduledChannelRunner {
  /** `at`: when it was due. The same one can be run again, also after a restart. `still`: neither paused, changed nor deleted since. */
  run(input: { jobId: string; channel: ScheduledJobChannel; at: string; still: () => boolean }): Promise<ChannelRunResult>
}

/**
 * The Automations inbox's record of runs (`AutomationRuns`): the scheduler says when an occurrence is claimed, what
 * became known about it, and how it ended; the ledger says what the run's agent reported.
 */
export interface ScheduledRunLedger {
  begin(input: { jobId: string; jobName: string; occurrenceKey: string; projectId?: string; botId?: string; activationId?: string; state?: 'queued' | 'running' }): unknown
  update(jobId: string, occurrenceKey: string, patch: { threadId?: string; engineRunId?: string; turnId?: string; state?: InboxRunState; until?: string }): void
  finish(input: { jobId: string; occurrenceKey: string; jobName?: string; projectId?: string; botId?: string; failed: boolean; silent?: boolean; error?: string; threadId?: string }): { level?: RunLevel; summary?: string }
  openRuns(): Array<{ jobId: string; occurrenceKey: string; engineRunId?: string }>
}

/** How often stored webhook payloads nothing references are swept. */
const PAYLOAD_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000

/** Where job webhook secrets are kept (the profile secret store). */
export interface ScheduledWebhookSecrets {
  write(ref: string, value: string): void
  delete(ref: string): void
}

/** A webhook request the job's state or kind cannot take; the message says why and is shown to the person. */
export class ScheduledWebhookError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ScheduledWebhookError'
  }
}

export function webhookSecretRef(jobId: string): string {
  return `scheduled-webhook-${jobId}`
}

/** 256 random bits; the whole string is the HMAC key. */
export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString('base64url')}`
}

/** What the orchestrator reports when a scheduled turn's Run Engine run ends. */
/**
 * The saved agent a run used, marked `changed` when it was published again since the last run that used it (the
 * person sees "agent changed since last run" on that run).
 */
export function ranAgent(job: Pick<ScheduledJob, 'runHistory'>, agent: ScheduledRunAgent): ScheduledRunAgent {
  const history = job.runHistory ?? []
  let previous: ScheduledRunAgent | undefined
  for (let index = history.length - 1; index >= 0 && !previous; index -= 1) {
    const used = history[index]!.agent
    if (used?.definitionId === agent.definitionId) previous = used
  }
  const { changed: _ignored, ...plain } = agent
  return previous && previous.revision !== agent.revision ? { ...plain, changed: true } : plain
}

export interface ScheduledOccurrenceSettled {
  jobId: string
  occurrenceKey: string
  runId: string
  status: ScheduledOccurrenceResult['status']
  /** With `waiting`: when the usage limit the run hit resets. */
  retryAt?: string
  text?: string
  error?: string
  /** The model the run's binding used. */
  selection?: ScheduledRunDetails['selection']
  /** The permission mode the run's binding enforced. */
  permissionMode?: ScheduledRunDetails['permissionMode']
}

/**
 * Skips that only mean the bot's previous run of this automation still goes (`BotEngine.runScheduledOccurrence`): a
 * timed occurrence is skipped, but a request delivery waits until the bot can take it.
 */
const BOT_BUSY_SKIPS: ReadonlySet<string> = new Set(['previous_run_still_queued', 'previous_run_still_running', 'previous_run_waiting', 'bot_waiting_for_owner', 'waiting_for_internet'])

/** Why a bot's schedule is paused when every occurrence would be skipped the same way: no bots here, or its bot is deleted. */
const LASTING_BOT_SKIPS: Record<string, string | undefined> = {
  bots_unavailable: 'Bots could not be opened in this profile. Resume it once they are back.',
  bot_deleted: 'Its bot was deleted.',
}

/** Whether a job will run with nobody asking: it is on, or its pause ends by itself. */
export const runsByItself = (job: ScheduledJob): boolean =>
  job.enabled || job.resumeAt !== undefined || (!!job.bot && job.pausedReason === LASTING_BOT_SKIPS.bots_unavailable)

export class ScheduledJobService extends EventEmitter {
  private readonly lifecycle = new OwnedWorkBarrier()
  private shutdownPromise?: Promise<void>
  private ticker: NodeJS.Timeout | null = null
  private watchdog: NodeJS.Timeout | null = null
  /** Jobs this service is running now, concurrently; the claim, not this map, decides who owns a run. */
  private inFlight = new Map<string, Promise<void>>()
  /** A wake that arrived during a tick: one more tick runs after it. */
  private wakeRequested = false
  private catchUpTimer: NodeJS.Timeout | null = null
  /** Exact durable claims made by this service and not yet finalized. */
  private ownedRunClaims = new Map<string, string>()
  private lastTickError: string | null = null
  private lastHeartbeatAt: string | null = null
  /** The scheduler's newest downtime, read from the heartbeat persisted before it; only runs due in it were missed. */
  private downtime: SchedulerDowntime | undefined
  private lastSuccessAt: string | null = null
  private tickInProgress = false
  /** When true, future ticks are no-ops (stop does not wait for in-flight LLM). */
  private stopped = true
  /** Release fn for the tick lock held by the current tick, if any. */
  private releaseTickLock: (() => void) | null = null
  /** Last successfully observed job counts (survive peer lock contention on status). */
  private lastJobCount = 0
  private lastDueCount = 0
  private webhookSecrets: ScheduledWebhookSecrets | null = null
  private questionProbe: ((threadId: string) => boolean) | null = null
  /** Why the webhook listener is not up (a taken port), shown with the scheduler's errors. */
  private webhookListenerError: string | null = null
  private lastPayloadSweepAt = 0
  /** The last occurrence whose end was announced, per job: the turn's return and the run's end both report it. */
  private readonly announced = new Map<string, string>()
  private botRunner: ScheduledBotRunner | null = null
  /** Work that follows every tick in this process, lock or not (the bots' queue, their usage-limit resets). */
  private tickHook: ((now: Date) => Promise<unknown> | unknown) | null = null
  private clock: () => Date = () => new Date()
  private channelRunner: ScheduledChannelRunner | null = null
  /** Channel jobs whose Group could not be reached, until when: only `channels.ready` or their next time tries again, never a tick by itself. */
  private readonly waitingChannels = new Map<string, number>()
  /** Grows with each change that can let a waiting one run. A run that began before it is not held back after it. */
  private channelChanges = 0
  /** The profile's saved keys, by name; without it a job that names keys runs as if they were stored. */
  private keyStore: { has(name: string): boolean } | null = null
  /** The inbox's record of runs; without it runs are only in each job's history. */
  private ledger: ScheduledRunLedger | null = null

  constructor(
    private runner: ScheduledJobRunner,
    private store: ScheduledJobStore,
    private threadStore?: ThreadDataStore,
    private projectManager?: ProjectManager
  ) {
    super()
    // A claim that died before its run was admitted may leave an empty per-run thread behind.
    this.store.setOrphanedThreadHandler((orphan) => this.discardOrphanedThread(orphan))
    // A job that is gone (deleted, or its repeat spent) takes its webhook secret with it.
    this.store.setJobRemovedHandler((job) => {
      if (job.trigger?.webhook) this.webhookSecrets?.delete(job.trigger.webhook.secretRef)
      try {
        this.emit('jobRemoved', job.id, job)
      } catch {
        /* a listener never breaks a delete */
      }
    })
  }

  /**
   * Where bots' occurrences run; without it a bot's occurrence is skipped as "bots unavailable", and its schedule is
   * paused for that reason. Once bots are back, the schedules paused only for that reason resume.
   */
  setBotRunner(runner: ScheduledBotRunner | null): void {
    this.botRunner = runner
    if (!runner) return
    let resumed = false
    for (const job of this.store.listJobs()) {
      if (!job.bot || job.enabled || job.pausedReason !== LASTING_BOT_SKIPS.bots_unavailable) continue
      try {
        if (this.store.resumeJob(job.id, job.starter)) resumed = true
      } catch (error) {
        console.warn('a bot schedule paused while bots were unavailable could not resume', { jobId: job.id, error: error instanceof Error ? error.message : String(error) })
      }
    }
    if (resumed) this.emitUpdated()
  }

  setChannelRunner(runner: ScheduledChannelRunner | null): void {
    this.channelRunner = runner
  }

  /**
   * The schedules of Group channels. They run on this scheduler, but the Automations page, the agents' schedule tools,
   * the CLI and other computers neither see nor change them: each posts as its owner, who alone manages it in the channel.
   */
  readonly channels = {
    list: (): ScheduledJob[] => this.store.listJobs().filter((job) => job.channel),
    create: (input: Parameters<ScheduledJobStore['createJob']>[0] & { channel: ScheduledJobChannel }, id: string): ScheduledJob => {
      this.lifecycle.assertAccepting()
      return this.store.createJob(input, { id })
    },
    update: (id: string, patch: Pick<ScheduledJob, 'channel' | 'schedule'> & { nextRunAt?: string | null }): boolean => this.changeChannel(id, () => this.store.updateJob(id, patch)),
    pause: (id: string): boolean => this.changeChannel(id, () => this.store.pauseJob(id)),
    resume: (id: string, starter: Starter): boolean => this.changeChannel(id, () => this.store.resumeJob(id, starter)),
    remove: (id: string): boolean => this.changeChannel(id, () => this.store.deleteJob(id)),
    /** A Group may be reachable again: what waited for one is tried once more, now. */
    ready: (): void => {
      this.channelChanges += 1
      if (!this.waitingChannels.size) return
      this.waitingChannels.clear()
      this.wake()
    }
  }

  private changeChannel(id: string, change: () => unknown): boolean {
    this.lifecycle.assertAccepting()
    if (!this.isChannelJob(id) || !change()) return false
    this.channelChanges += 1
    this.waitingChannels.delete(id)
    return true
  }

  private isChannelJob(id: string): boolean {
    return Boolean(this.store.getJob(id)?.channel)
  }

  /** Runs after every tick of this process (bot upkeep); its failure never stops the scheduler. */
  setTickHook(hook: ((now: Date) => Promise<unknown> | unknown) | null): void {
    this.tickHook = hook
  }

  /** The clock claims and bot occurrences read (tests set it). */
  setClock(clock: () => Date): void {
    this.clock = clock
  }

  /** Where each run is recorded for the Automations inbox (its report, its state, its Needs you items). */
  setRunLedger(ledger: ScheduledRunLedger | null): void {
    this.ledger = ledger
  }

  /** The ledger never stops a run: a failure to record is logged and the run goes on. */
  private record(what: string, work: (ledger: ScheduledRunLedger) => void): void {
    if (!this.ledger) return
    try {
      work(this.ledger)
    } catch (error) {
      console.warn('an automation run could not be recorded in the inbox', { what, error: error instanceof Error ? error.message : String(error) })
    }
  }

  /** Where saved keys are looked up before a run that names them starts. */
  setKeyStore(store: { has(name: string): boolean } | null): void {
    this.keyStore = store
  }

  /** The first saved key the job names that is not stored, or undefined. A store that cannot be read counts as missing. */
  private missingKey(job: Pick<ScheduledJob, 'keys'>): string | undefined {
    if (!job.keys?.length || !this.keyStore) return undefined
    return job.keys.find((name) => {
      try {
        return !this.keyStore!.has(name)
      } catch {
        return true
      }
    })
  }

  /** True while the scheduler is started: only then does anything start a webhook delivery. */
  isRunning(): boolean {
    return !this.stopped && !this.lifecycle.stopping
  }

  /**
   * Whether a thread has a question waiting for the person (the profile's question service), for the
   * job view's live status. Without it a working occurrence shows as running.
   */
  setQuestionProbe(probe: ((threadId: string) => boolean) | null): void {
    this.questionProbe = probe
  }

  /** Where webhook secrets live; without it a job cannot get a webhook. */
  setWebhookSecrets(secrets: ScheduledWebhookSecrets | null): void {
    this.webhookSecrets = secrets
  }

  /** The webhook listener could not start (or started again); shown in the scheduler status. */
  setWebhookListenerError(message: string | null): void {
    this.webhookListenerError = message
  }

  /**
   * Gives a job a webhook trigger and returns its signing secret, the only time it is shown. Refused for a job
   * that cannot take one (a one-time job, an agent-created job) and for a job that already has one.
   */
  enableWebhook(id: string): { job: ScheduledJob; secret: string } {
    this.lifecycle.assertAccepting()
    const secrets = this.requireWebhookSecrets()
    const job = this.store.getJob(id)
    if (!job || job.channel) throw new ScheduledWebhookError(`Job not found: ${id}`)
    if (job.trigger?.webhook) throw new ScheduledWebhookError('This job already has a webhook. Rotate its secret to get a new one.')
    // An agent-added automation takes requests only once kept; a bot and a one-time job never do.
    const refusal = requestRefusal(job)
    if (refusal) throw new ScheduledWebhookError(refusal)
    const secretRef = webhookSecretRef(id)
    const secret = generateWebhookSecret()
    secrets.write(secretRef, secret)
    let updated: ScheduledJob | null
    try {
      updated = this.store.setWebhookTrigger(id, { scheme: 'mousse', secretRef, createdAt: new Date().toISOString() })
    } catch (error) {
      secrets.delete(secretRef)
      throw error instanceof Error ? new ScheduledWebhookError(error.message) : error
    }
    if (!updated) {
      secrets.delete(secretRef)
      throw new ScheduledWebhookError(`Job not found: ${id}`)
    }
    this.emitUpdated()
    return { job: updated, secret }
  }

  /** Replaces the job's signing secret at once (the old one stops verifying) and returns the new one, shown only now. */
  rotateWebhook(id: string): { job: ScheduledJob; secret: string } {
    this.lifecycle.assertAccepting()
    const secrets = this.requireWebhookSecrets()
    const trigger = this.store.getJob(id)?.trigger?.webhook
    if (!trigger) throw new ScheduledWebhookError('This job has no webhook to rotate.')
    const secret = generateWebhookSecret()
    secrets.write(trigger.secretRef, secret)
    const updated = this.store.setWebhookTrigger(id, { ...trigger, rotatedAt: new Date().toISOString() })
    if (!updated) throw new ScheduledWebhookError(`Job not found: ${id}`)
    this.emitUpdated()
    return { job: updated, secret }
  }

  /** Takes the webhook off the job: requests stop verifying at once, the secret is deleted, a waiting delivery is dropped. */
  disableWebhook(id: string): ScheduledJob {
    this.lifecycle.assertAccepting()
    const secrets = this.requireWebhookSecrets()
    const trigger = this.store.getJob(id)?.trigger?.webhook
    if (!trigger) throw new ScheduledWebhookError('This job has no webhook.')
    const updated = this.store.setWebhookTrigger(id, undefined)
    if (!updated) throw new ScheduledWebhookError(`Job not found: ${id}`)
    secrets.delete(trigger.secretRef)
    this.emitUpdated()
    return updated
  }

  /** The job's recent webhook requests and what became of each, newest first. */
  listWebhookDeliveries(id: string): ScheduledWebhookDelivery[] {
    if (!this.store.getJob(id)) throw new ScheduledWebhookError(`Job not found: ${id}`)
    return this.store.listWebhookDeliveries(id)
  }

  /** Resend: runs the job again with the payload an earlier delivery stored; it starts within seconds. */
  resendWebhook(id: string, occurrenceId: string, starter: Starter): { occurrenceId: string } {
    this.lifecycle.assertAccepting()
    let result: { occurrenceId: string }
    try {
      result = this.store.resendWebhook(id, occurrenceId, starter)
    } catch (error) {
      throw error instanceof Error ? new ScheduledWebhookError(error.message) : error
    }
    this.emitUpdated()
    this.wake()
    return result
  }

  /**
   * Pull request events for a thread-event job: they start a run within seconds, or wait for the rate limit; one its
   * own run caused (`own`) is only logged. See `ScheduledJobStore.queueThreadEvent`.
   */
  queueThreadEvent(id: string, kinds: ThreadEventKind[], options: { own?: string } = {}): void {
    if (this.lifecycle.stopping) return
    const outcome = this.store.queueThreadEvent(id, kinds, { now: this.clock(), ...options })
    if (outcome === 'unknown') return
    this.emitUpdated()
    if (outcome === 'started') this.wake()
  }

  /** Whether a delivery's payload is still stored (Resend). */
  hasWebhookPayload(id: string, occurrenceId: string): boolean {
    return this.store.hasWebhookPayload(id, occurrenceId)
  }

  private requireWebhookSecrets(): ScheduledWebhookSecrets {
    if (!this.webhookSecrets) throw new ScheduledWebhookError('Webhooks are not available in this profile.')
    return this.webhookSecrets
  }

  /** Stored webhook payloads nothing references are removed about once a day. */
  private sweepWebhookPayloadsIfDue(): void {
    const now = Date.now()
    if (now - this.lastPayloadSweepAt < PAYLOAD_SWEEP_INTERVAL_MS) return
    this.lastPayloadSweepAt = now
    try {
      this.store.sweepWebhookPayloads(now)
    } catch {
      /* the next day's sweep retries; leftover files are harmless */
    }
  }

  start(): void {
    this.lifecycle.assertAccepting()
    if (this.ticker) return
    this.stopped = false
    // Crash recovery: dead running owners → interrupted before first tick claims.
    try {
      this.store.reconcileStaleRunningJobs()
    } catch {
      /* best-effort; tick will retry under lock */
    }
    void this.tick()
    this.ticker = setInterval(() => {
      void this.tick()
    }, TICKER_INTERVAL_MS)
    this.watchdog = setInterval(() => this.watchdogCheck(), TICKER_INTERVAL_MS)
  }

  /**
   * Stop scheduling future ticks. Does not resume in-flight external LLM calls;
   * the current tick releases the tick lock in its finally. Jobs interrupted by
   * process death are reconciled on next start.
   */
  stop(): void {
    this.stopped = true
    if (this.catchUpTimer) {
      clearTimeout(this.catchUpTimer)
      this.catchUpTimer = null
    }
    if (this.ticker) {
      clearInterval(this.ticker)
      this.ticker = null
    }
    if (this.watchdog) {
      clearInterval(this.watchdog)
      this.watchdog = null
    }
    if (!this.tickInProgress && this.releaseTickLock) {
      try {
        this.releaseTickLock()
      } catch {
        /* ignore */
      }
      this.releaseTickLock = null
    }
  }

  /** Permanent profile teardown is separate from temporarily disabling scheduling. */
  beginShutdown(): void {
    this.lifecycle.beginShutdown()
    this.stop()
  }

  getActiveCount(): number { return this.lifecycle.count }
  /** The work `getActiveCount` counts. A tick and a job's run are the profile's work (`scope: null`), whatever thread the run uses. */
  getActiveWork(): OwnedWorkEntry[] { return this.lifecycle.entries() }

  shutdown({ timeoutMs = 30_000 }: { timeoutMs?: number } = {}): Promise<void> {
    this.beginShutdown()
    if (this.shutdownPromise) return this.shutdownPromise
    const pending = this.lifecycle.waitForIdle(timeoutMs).then(() => {
      this.interruptOwnedRuns('Interrupted by profile shutdown before execution')
    })
    this.shutdownPromise = pending
    void pending.catch(() => { if (this.shutdownPromise === pending) this.shutdownPromise = undefined })
    return pending
  }

  listJobs(): ScheduledJob[] {
    return this.store.listJobs().filter((job) => !job.channel).map((job) => this.withLiveStatus(job))
  }

  getJob(id: string): ScheduledJob | undefined {
    const job = this.store.getJob(id)
    return job && !job.channel ? this.withLiveStatus(job) : undefined
  }

  /**
   * The current occurrence's thread and whether it waits for the person, from the moment it is claimed:
   * a claim that is running its turn (`runClaim.threadId`, set once the thread is chosen), else an
   * admitted or running occurrence the claim handed over. A queued occurrence and a job with nothing
   * under way show their own state. Derived when listed, never stored.
   */
  private withLiveStatus(job: ScheduledJob): ScheduledJob {
    const pending = job.pendingOccurrence
    const threadId = (job.state === 'running' ? job.runClaim?.threadId : undefined) ??
      (pending && pending.state !== 'queued' ? pending.threadId : undefined)
    if (!threadId) return job
    let waiting = false
    try {
      waiting = this.questionProbe?.(threadId) ?? false
    } catch {
      // An unreadable question list shows the occurrence as running.
    }
    return { ...job, liveStatus: waiting ? 'needs_answer' : 'running', liveThreadId: threadId }
  }

  createJob(input: Parameters<ScheduledJobStore['createJob']>[0], options?: Parameters<ScheduledJobStore['createJob']>[1]): ScheduledJob {
    this.lifecycle.assertAccepting()
    const job = this.store.createJob(input, options)
    this.emitUpdated()
    return job
  }

  private editBotSchedule(id: string, save: () => ScheduledJob | null): ScheduledJob | null {
    const job = this.store.getJob(id)
    if (!job?.bot || !this.botRunner?.editSchedule) return save()
    let saved: ScheduledJob | null = null
    try {
      return this.botRunner.editSchedule(job.bot.botId, () => { saved = save(); return saved })
    } catch (error) {
      if (!saved) throw error
      // The shared job file committed before the bot database step failed. Keep that successful edit
      // and its normal updated event; revision checks still fence Send, and reconciliation retries cleanup.
      console.warn('A schedule edit was saved but its approval cleanup failed', { jobId: id, error: error instanceof Error ? error.message : String(error) })
      return saved
    }
  }

  updateJob(id: string, patch: Partial<ScheduledJob>): ScheduledJob | null {
    this.lifecycle.assertAccepting()
    if (this.isChannelJob(id)) return null
    // The live status is derived when listed; a patch that carries it back never stores it.
    const { liveStatus: _status, liveThreadId: _thread, ...stored } = patch
    const job = this.editBotSchedule(id, () => this.store.updateJob(id, stored))
    if (job) this.emitUpdated()
    return job
  }

  deleteJob(id: string): boolean {
    this.lifecycle.assertAccepting()
    if (this.isChannelJob(id)) return false
    const deleted = this.store.deleteJob(id)
    if (deleted) this.emitUpdated()
    return deleted
  }

  pauseJob(id: string, reason?: string, resumeAt?: string): ScheduledJob | null {
    this.lifecycle.assertAccepting()
    if (this.isChannelJob(id)) return null
    const job = this.editBotSchedule(id, () => this.store.pauseJob(id, reason, resumeAt))
    if (job) this.emitUpdated()
    return job
  }

  resumeJob(id: string, starter: Starter): ScheduledJob | null {
    this.lifecycle.assertAccepting()
    if (this.isChannelJob(id)) return null
    const job = this.editBotSchedule(id, () => this.store.resumeJob(id, starter))
    if (job) this.emitUpdated()
    return job
  }

  /** Keep: an agent-added automation loses only its end (`ScheduledJobStore.keepJob`). */
  keepJob(id: string, starter: Starter): ScheduledJob | null {
    if (this.isChannelJob(id)) return null
    this.store.keepJob(id, starter)
    const job = this.store.getJob(id) ?? null
    this.emitUpdated()
    return job
  }

  extendJob(id: string, starter: Starter, days?: number): ScheduledJob | null {
    this.lifecycle.assertAccepting()
    if (this.isChannelJob(id)) return null
    const job = this.store.extendJob(id, starter, days)
    if (job) this.emitUpdated()
    return job
  }

  triggerJob(id: string, starter: Starter): ScheduledJob | null {
    this.lifecycle.assertAccepting()
    if (this.isChannelJob(id)) return null
    const job = this.store.triggerJob(id, starter)
    if (job) this.emitUpdated()
    return job
  }

  /**
   * Runs a tick now (Run now should start within seconds, not at the next minute), or once more after
   * the tick in progress. A no-op while stopped or shutting down.
   */
  wake(): void {
    if (this.stopped || this.lifecycle.stopping) return
    if (this.tickInProgress) {
      this.wakeRequested = true
      return
    }
    void this.tick()
  }

  /**
   * A scheduled turn's run ended (reported by the orchestrator, from whichever process drained the turn).
   * Releases the occurrence, records its outcome and archives a `[SILENT]` per-run thread now, not at the next tick.
   */
  occurrenceSettled(event: ScheduledOccurrenceSettled): void {
    try {
      const before = this.store.getJob(event.jobId)
      if (!before) return this.endRunsOfDeletedJobs()
      const threadId = before?.pendingOccurrence?.occurrenceKey === event.occurrenceKey ? before.pendingOccurrence.threadId : before?.runClaim?.threadId
      const silent = event.status === 'ok' && typeof event.text === 'string' && isSilentOutput(event.text)
      const job = this.store.completeOccurrence(
        event.jobId,
        event.occurrenceKey,
        { status: event.status, text: event.text, error: event.error, silent, ...(event.retryAt ? { retryAt: event.retryAt } : {}) },
        { runId: event.runId, ...(event.selection ? { selection: event.selection } : {}), ...(event.permissionMode ? { permissionMode: event.permissionMode } : {}) }
      )
      // A job whose last repeat this was is gone by now; its run still ended.
      const ours = before?.pendingOccurrence?.occurrenceKey === event.occurrenceKey || before?.runClaim?.occurrenceKey === event.occurrenceKey
      if (before && ours && (job || !this.store.getJob(event.jobId))) this.announceRunEnd(before, event.occurrenceKey, { status: event.status, silent, ...(event.error ? { error: event.error } : {}), ...(threadId ? { threadId } : {}), ...(event.retryAt ? { retryAt: event.retryAt } : {}) })
      // A finished run on the project's checkout leaves nothing to keep open: its reply is in the run record and
      // the thread stays reachable from it. A new-worktree thread holds the run's work, so it stays open.
      if (threadId && (silent || (event.status === 'ok' && before?.workspace?.kind !== 'newWorktree'))) this.archivePerRunThread(event.jobId, threadId)
      if (job) this.emitUpdated()
    } catch (error) {
      this.lastTickError = error instanceof Error ? error.message : String(error)
    }
  }

  /**
   * A job deleted while it ran, often by its own agent once its work was done, holds no occurrence any more to settle:
   * its run ends in the inbox when the Run Engine says it did. One with no run there (a saved agent's, a workflow's) ends
   * when it returns (`executeJob`); here it was cut off.
   */
  private endRunsOfDeletedJobs(): void {
    this.record('finish of a deleted job', (ledger) => {
      for (const { jobId, occurrenceKey, engineRunId } of ledger.openRuns()) {
        if (this.store.getJob(jobId) || (!engineRunId && this.inFlight.has(jobId))) continue
        const view = engineRunId ? this.store.probeRun(engineRunId) : 'absent'
        if (view === 'unavailable' || (view !== 'absent' && !TERMINAL_RUN_STATUSES.has(view.status))) continue
        const { status, error } = occurrenceResultOfRun(view === 'absent' ? { status: 'interrupted' } : view)
        ledger.finish({ jobId, occurrenceKey, failed: status !== 'ok', ...(error ? { error } : {}) })
      }
    })
  }

  /** A per-run thread that is done leaves the sidebar and stops counting toward the job's cap; only a thread this job made is touched. */
  private archivePerRunThread(jobId: string, threadId: string): void {
    try {
      if (this.threadStore?.getThread(threadId)?.scheduledJobId === jobId) this.threadStore.setThreadArchived(threadId, true)
    } catch {
      /* best effort */
    }
  }

  /**
   * Discards the empty per-run thread of an occurrence that never produced anything. Only a thread this
   * job created, and never while the Run Engine may still start the run that was admitted on it.
   */
  discardOrphanedThread(orphan: { jobId: string; threadId: string; runId?: string }): void {
    try {
      if (this.threadStore?.getThread(orphan.threadId)?.scheduledJobId !== orphan.jobId) return
      if (orphan.runId) {
        const view = this.store.probeRun(orphan.runId)
        if (view === 'unavailable' || (view !== 'absent' && !TERMINAL_RUN_STATUSES.has(view.status))) return
      }
      this.threadStore.discardUnusedThread(orphan.threadId)
    } catch {
      /* the thread has content, or is already gone: it stays */
    }
  }

  /**
   * Status snapshot. Peer lock contention does not throw — preserves last known
   * counts and records lock-busy in lastTickError when needed.
   */
  getStatus(): SchedulerStatus {
    const persisted = readTickerHeartbeat(this.store.homeDir)
    const activeJobIds = [...this.inFlight.keys()]
    const activeJobId = activeJobIds[0] ?? null

    try {
      const jobs = this.store.listJobs()
      this.lastJobCount = jobs.length
      this.lastDueCount = this.store.getDueCount()
      return {
        running: this.ticker !== null && !this.stopped,
        lastHeartbeatAt: this.lastHeartbeatAt ?? persisted.heartbeatAt,
        lastSuccessAt: this.lastSuccessAt ?? persisted.successAt,
        lastTickError: this.lastTickError ?? this.webhookListenerError,
        activeJobId,
        activeJobIds,
        jobCount: this.lastJobCount,
        dueCount: this.lastDueCount
      }
    } catch (err) {
      if (err instanceof FileLockBusyError) {
        if (!this.lastTickError) {
          this.lastTickError = `Scheduler status lock busy: ${err.message}`
        }
        return {
          running: this.ticker !== null && !this.stopped,
          lastHeartbeatAt: this.lastHeartbeatAt ?? persisted.heartbeatAt,
          lastSuccessAt: this.lastSuccessAt ?? persisted.successAt,
          lastTickError: this.lastTickError,
          activeJobId,
          activeJobIds,
          jobCount: this.lastJobCount,
          dueCount: this.lastDueCount
        }
      }
      throw err
    }
  }

  private emitUpdated(): void {
    try {
      this.emit('updated', this.listJobs())
    } catch (err) {
      if (err instanceof FileLockBusyError) {
        this.lastTickError = `Scheduler update lock busy: ${err.message}`
      } else {
        throw err
      }
    }
    try {
      this.emit('status', this.getStatus())
    } catch {
      // getStatus is fail-soft for lock busy; never reject tick finally.
    }
  }

  private watchdogCheck(): void {
    if (this.stopped || !this.ticker) return

    try {
      const status = this.getStatus()
      const heartbeatAt = status.lastHeartbeatAt
      if (!heartbeatAt) return

      const ageMs = Date.now() - new Date(heartbeatAt).getTime()
      if (ageMs > TICKER_INTERVAL_MS * 2 + 5000) {
        this.lastTickError = `Scheduler heartbeat stale (${Math.round(ageMs / 1000)}s)`
        this.emit('status', this.getStatus())
        if (!this.tickInProgress) {
          void this.tick()
        }
      }
    } catch {
      /* never crash the watchdog */
    }
  }

  private async tick(): Promise<void> {
    if (this.stopped || this.lifecycle.stopping || this.tickInProgress) return
    try { await this.lifecycle.run('scheduled-tick', () => this.tickOwned(), null) }
    catch (error) { this.lastTickError = error instanceof Error ? error.message : String(error) }
    await this.runTickHook()
  }

  private async runTickHook(): Promise<void> {
    if (!this.tickHook) return
    try {
      await this.tickHook(this.clock())
    } catch (error) {
      console.warn('scheduler upkeep failed; the next tick tries again', { error: error instanceof Error ? error.message : String(error) })
    }
  }

  /**
   * One tick now, started or not, and the runs it started, to their return (tests, and a check by hand). Nothing runs
   * once the profile is shutting down.
   */
  async tickNow(): Promise<void> {
    if (this.lifecycle.stopping || this.tickInProgress) return
    try { await this.lifecycle.run('scheduled-tick', () => this.tickOwned(true), null) }
    catch (error) { this.lastTickError = error instanceof Error ? error.message : String(error) }
    await Promise.all([...this.inFlight.values()])
    await this.runTickHook()
  }

  private async tickOwned(force = false): Promise<void> {
    if ((this.stopped && !force) || this.tickInProgress) return

    const releaseTickLock = tryAcquireTickLock(join(this.store.homeDir, 'scheduled', '.tick.lock'))
    if (!releaseTickLock) return

    this.releaseTickLock = releaseTickLock
    this.tickInProgress = true
    try {
      if (this.stopped && !force) return

      // The last tick before this one, by any process, read before it is overwritten: a gap means the scheduler was down.
      const tickAt = this.clock()
      const persisted = readTickerHeartbeat(this.store.homeDir)
      this.downtime = persisted.downtime ?? this.downtime
      const previousTick = persisted.heartbeatAt
      if (previousTick && tickAt.getTime() - Date.parse(previousTick) > MISSED_GRACE_MS) {
        this.downtime = { from: previousTick, to: tickAt.toISOString() }
      }
      this.lastHeartbeatAt = tickAt.toISOString()
      recordTickerHeartbeat(false, this.store.homeDir, tickAt, this.downtime)

      // Jobs this process is already running are not claimed again, and a catch-up after downtime starts a few
      // runs per tick, not every overdue job in the same second; the rest stay due and follow shortly.
      this.sweepWebhookPayloadsIfDue()
      this.endRunsOfDeletedJobs()
      let saved = false
      const dueJobs = this.store.claimDueJobs(tickAt, { limit: MAX_STARTS_PER_TICK, skipJobIds: new Set([...this.inFlight.keys(), ...[...this.waitingChannels].filter(([, until]) => tickAt.getTime() < until).map(([id]) => id)]), ...(this.downtime ? { downtime: this.downtime } : {}), onSaved: () => { saved = true } })
      // What the tick changed (a job that ended at its time, a timed pause that ended, a claim) is told like any other change.
      if (saved) this.emitUpdated()
      if (dueJobs.length >= MAX_STARTS_PER_TICK) this.scheduleCatchUp()
      for (const job of dueJobs) {
        if (job.runClaim) this.ownedRunClaims.set(job.id, job.runClaim.token)
      }
      // Due jobs run concurrently: one long turn must not delay the others, nor the heartbeat.
      for (const job of dueJobs) {
        if (this.lifecycle.stopping) {
          if (job.runClaim) this.interruptOwnedRun(job.id, job.runClaim.token, 'Interrupted by profile shutdown before execution')
          continue
        }
        if (this.stopped && !force) {
          if (job.runClaim) this.interruptOwnedRun(job.id, job.runClaim.token, 'Interrupted when scheduling stopped before execution')
          continue
        }
        this.startJob(job)
      }

      if (this.lifecycle.stopping) return
      this.lastSuccessAt = new Date().toISOString()
      this.lastTickError = null
      recordTickerHeartbeat(true, this.store.homeDir)
    } catch (err) {
      this.lastTickError = err instanceof Error ? err.message : String(err)
    } finally {
      this.tickInProgress = false
      try {
        releaseTickLock()
      } catch {
        /* ignore */
      }
      if (this.releaseTickLock === releaseTickLock) {
        this.releaseTickLock = null
      }
      try {
        this.emit('status', this.getStatus())
      } catch {
        /* never reject the tick promise from status emission */
      }
      // A wake that arrived while claims were being taken runs one more tick.
      if (this.wakeRequested) {
        this.wakeRequested = false
        void this.tick()
      }
    }
  }

  /** Another tick soon, for due jobs a bounded start left behind. */
  private scheduleCatchUp(): void {
    if (this.catchUpTimer || this.stopped) return
    this.catchUpTimer = setTimeout(() => {
      this.catchUpTimer = null
      this.wake()
    }, CATCH_UP_DELAY_MS)
    this.catchUpTimer.unref?.()
  }

  /** Starts a claimed job without waiting for it; the claim, not the tick, owns the run until it is finalized. */
  private startJob(job: ScheduledJob): void {
    if (this.inFlight.has(job.id)) {
      // Not reachable through `claimDueJobs` (it skips these jobs), but a claim that is not run must not stay held.
      if (job.runClaim) this.interruptOwnedRun(job.id, job.runClaim.token, 'Interrupted: the previous run of this job was still finishing')
      return
    }
    let run: Promise<void>
    try {
      run = this.lifecycle.run('scheduled-run', () => this.executeJob(job), null)
    } catch (error) {
      // The profile started shutting down between the claim and its start.
      if (job.runClaim) this.interruptOwnedRun(job.id, job.runClaim.token, 'Interrupted by profile shutdown before execution')
      this.lastTickError = error instanceof Error ? error.message : String(error)
      return
    }
    const tracked = run.catch((error) => {
      this.lastTickError = error instanceof Error ? error.message : String(error)
    }).finally(() => {
      if (this.inFlight.get(job.id) === tracked) this.inFlight.delete(job.id)
    })
    this.inFlight.set(job.id, tracked)
  }

  /**
   * The prompt this occurrence sends. Only a webhook delivery fills placeholders, from the body its request stored.
   * Whether the prompt is a workflow is decided on the template, never on the filled text; a workflow takes no
   * webhook data, so a workflow template with placeholders is refused rather than given untrusted arguments.
   */
  private promptFor(
    job: ScheduledJob,
    claim: ScheduledJob['runClaim']
  ): { error?: undefined; prompt: string; missing: string[] } | { error: string; prompt?: undefined; missing?: undefined } {
    // Pull request events say what woke the run, in the daemon's own words (nothing from the pull request's text).
    const events = threadEventsOfOccurrence(claim?.occurrenceKey)
    const wakesOn = job.trigger?.threadEvent
    if (events?.length && wakesOn && !isWorkflowPrompt(job.prompt)) return { prompt: `${job.prompt}\n\n(Woke on pull request #${wakesOn.number}: ${eventNouns(events)}.)`, missing: [] }
    const occurrenceId = claim?.webhookOccurrenceId
    if (!occurrenceId || !hasPlaceholders(job.prompt)) return { prompt: job.prompt, missing: [] }
    if (job.prompt.trimStart().startsWith('/')) return { error: 'A workflow prompt cannot use webhook placeholders.' }
    const bodyText = this.store.readWebhookBody(job.id, occurrenceId)
    if (bodyText === undefined) return { error: 'The webhook request this run needs is no longer stored.' }
    const rendered = renderPrompt(job.prompt, { bodyText })
    return { prompt: rendered.prompt, missing: rendered.missing }
  }

  /** Why the job cannot run because a thread it depends on is gone or archived; undefined when it can. Needs the thread store. */
  private goneThread(job: ScheduledJob): string | undefined {
    const store = this.threadStore
    if (!store) return undefined
    try {
      if (job.threadId) {
        const thread = store.getThread(job.threadId)
        if (!thread) return 'Its thread was deleted'
        if (thread.archivedAt) return 'Its thread was archived'
      }
      // An agent on another computer made it from a thread there, which this computer does not keep.
      if (job.createdBy && !job.createdBy.node && !store.getThread(job.createdBy.threadId)) return 'The thread that created it was deleted'
    } catch {
      return undefined
    }
    return undefined
  }

  /**
   * A bot's occurrence: the bot engine starts it in the bot's run lane (a new child thread, a run report in its chat)
   * under the bot's grant, or skips it. The claim ends at once either way; the bot's activation is the run.
   */
  private executeBotJob(job: ScheduledJob & { bot: NonNullable<ScheduledJob['bot']> }): void {
    const claim = job.runClaim
    if (!claim) return
    const now = this.clock()
    // A request delivery's key is its id, not a time: it happens now, and fills the prompt's placeholders from its body.
    let occurrenceAt = claim.webhookOccurrenceId ? now.toISOString() : claim.occurrenceKey
    let outcome: ReturnType<ScheduledBotRunner['runOccurrence']>
    try {
      const existing = this.botRunner?.findOccurrence({ botId: job.bot.botId, scheduleId: job.bot.scheduleId, occurrenceKey: claim.occurrenceKey })
      if (existing && 'kind' in existing) {
        outcome = existing
      } else if (existing) {
        occurrenceAt = existing.occurrenceAt
        outcome = 'messageId' in existing ? { kind: 'said', messageId: existing.messageId } : { kind: 'started', activationId: existing.activationId }
      } else {
        // Only detected downtime expires an occurrence. A busy tick may be arbitrarily late.
        let next = claim.missed ? computeNextRun(job.schedule, occurrenceAt, now) : null
        if (claim.missed && job.schedule.kind === 'interval') {
          const gap = (job.schedule.minutes ?? 1) * 60_000
          occurrenceAt = new Date(Date.parse(occurrenceAt) + Math.floor((now.getTime() - Date.parse(occurrenceAt)) / gap) * gap).toISOString()
          next = computeNextRun(job.schedule, occurrenceAt, now)
        } else if (claim.missed) {
          const hour = 60 * 60_000
          // Jump near now before walking: a year of minute ticks costs the same as a day.
          // The final window covers even the longest supported leap-day gap.
          for (const hours of [1, 24, 32 * 24, 366 * 24, CRON_SEARCH_YEARS * 366 * 24]) {
            const candidate = computeNextRun(job.schedule, new Date(now.getTime() - hours * hour).toISOString(), now)
            if (candidate && Date.parse(candidate) <= now.getTime() && Date.parse(candidate) >= Date.parse(occurrenceAt)) {
              occurrenceAt = candidate
              break
            }
          }
          // A sparse schedule can have a dense burst far back in that window. Narrow it
          // before walking too, so the walk never traverses more than an hour of minutes.
          let end = now.getTime()
          while (end - Date.parse(occurrenceAt) > hour) {
            const middle = Math.floor((Date.parse(occurrenceAt) + end) / 2)
            const candidate = computeNextRun(job.schedule, new Date(middle).toISOString(), now)
            if (candidate && Date.parse(candidate) <= now.getTime() && Date.parse(candidate) > Date.parse(occurrenceAt)) occurrenceAt = candidate
            else end = middle
          }
          next = computeNextRun(job.schedule, occurrenceAt, now)
          while (next && Date.parse(next) <= now.getTime() && Date.parse(next) > Date.parse(occurrenceAt)) {
            occurrenceAt = next
            next = computeNextRun(job.schedule, occurrenceAt, now)
          }
        }
        const expired = next && now.getTime() - Date.parse(occurrenceAt) >= Date.parse(next) - now.getTime()
        const missedReason = `Missed ${new Date(occurrenceAt).toLocaleDateString('en-US', { weekday: 'short' })} ${clockTime(occurrenceAt)} (computer off)`
        const rendered = this.promptFor(job, claim)
        outcome = expired ? { kind: 'skipped', reason: missedReason } : rendered.error !== undefined ? { kind: 'skipped', reason: rendered.error } : this.botRunner
          ? this.botRunner.runOccurrence({ jobId: job.id, starter: starterOfOccurrence(job, claim.occurrenceKey), botId: job.bot.botId, scheduleId: job.bot.scheduleId, prompt: rendered.prompt, ...(job.bot.say !== undefined ? { say: job.bot.say, ownerAsked: job.bot.ownerAsked } : {}), ...(job.bot.ownerBegan ? { ownerBegan: true as const } : {}), occurrenceAt, occurrenceKey: claim.occurrenceKey, ...(claim.missed ? { missed: claim.missed } : {}), now, ...(job.bot.model ? { model: job.bot.model } : {}), ...(job.bot.model && job.bot.pick?.model === job.bot.model ? { pick: job.bot.pick } : {}) })
          : { kind: 'skipped', reason: 'bots_unavailable' }
      }
    } catch (error) {
      outcome = { kind: 'skipped', reason: 'bot_unavailable' }
      console.warn('a bot occurrence could not start', { jobId: job.id, error: error instanceof Error ? error.message : String(error) })
    }
    // A request the bot can't take yet (its previous run of this automation still goes) waits in its pending slot, as a
    // request does while any automation's run goes on; meanwhile further requests are answered busy, not dropped.
    const busyDelivery = Boolean(claim.webhookOccurrenceId) && outcome.kind === 'skipped' && BOT_BUSY_SKIPS.has(outcome.reason)
    if (outcome.kind === 'not_ready' || busyDelivery) {
      if (this.store.releaseClaim(job.id, claim.token)) this.ownedRunClaims.delete(job.id)
      return
    }
    if (outcome.kind === 'skipped') console.warn('a bot schedule occurrence was skipped', { jobId: job.id, occurrenceAt: claim.occurrenceKey, reason: outcome.reason })
    if (outcome.kind === 'started') {
      const activationId = outcome.activationId
      this.record('bot run', (ledger) => ledger.begin({ jobId: job.id, jobName: job.name, occurrenceKey: claim.occurrenceKey, botId: job.bot.botId, activationId, state: 'queued', ...(job.projectId ? { projectId: job.projectId } : {}) }))
    }
    if (outcome.kind === 'checked' && outcome.failure) this.record('page check failed', ledger => {
      ledger.begin({ jobId: job.id, jobName: job.name, occurrenceKey: claim.occurrenceKey, botId: job.bot!.botId, state: 'running' })
      ledger.finish({ jobId: job.id, occurrenceKey: claim.occurrenceKey, failed: true, error: outcome.failure })
    })
    if (this.store.finishBotClaim(job.id, claim.token, { occurrenceAt, checked: outcome.kind === 'checked', ...(outcome.kind === 'skipped' ? { skipped: outcome.reason } : {}) }, now)) this.ownedRunClaims.delete(job.id)
    // A skip that every later occurrence would repeat pauses it once, with why, instead of skipping it forever.
    const lasting = outcome.kind === 'skipped' ? LASTING_BOT_SKIPS[outcome.reason] : undefined
    if (lasting && this.store.pauseJob(job.id, lasting)) this.emitUpdated()
  }

  /** A Group channel's occurrence. The claim is held until its message is posted or it is clear that it won't be. */
  private async executeChannelJob(job: ScheduledJob & { channel: ScheduledJobChannel }): Promise<void> {
    const claim = job.runClaim
    if (!claim) return
    const { token } = claim
    const changes = this.channelChanges
    this.waitingChannels.delete(job.id)
    const { at, expired } = latestDue(job.schedule, claim.occurrenceKey, this.clock())
    const still = () => {
      if (this.lifecycle.stopping) return false
      try {
        const now = this.store.getJob(job.id)
        return now?.enabled === true && now.runClaim?.token === token && now.channel?.sealed === job.channel.sealed
      } catch {
        return false
      }
    }
    let result: ChannelRunResult
    try {
      result = expired
        ? { kind: 'skipped', reason: 'Mousse was closed or offline then.' }
        : this.channelRunner
          ? await this.channelRunner.run({ jobId: job.id, channel: job.channel, at, still })
          : { kind: 'waiting' }
    } catch (error) {
      result = { kind: 'skipped', reason: 'It could not run.' }
      console.warn('a channel schedule could not run', { jobId: job.id, error: error instanceof Error ? error.name : 'unknown' })
    }
    if (result.kind === 'waiting') {
      if (this.store.releaseClaim(job.id, token)) this.ownedRunClaims.delete(job.id)
      const next = computeNextRun(job.schedule, at)
      if (changes === this.channelChanges) this.waitingChannels.set(job.id, next ? Date.parse(next) : Infinity)
      return
    }
    const reason = 'reason' in result ? result.reason : undefined
    if (this.store.finishBotClaim(job.id, token, { occurrenceAt: at, ...(reason ? { skipped: reason } : {}), ...(result.kind === 'nothing' ? { checked: true } : {}) }, this.clock())) this.ownedRunClaims.delete(job.id)
    if (result.kind === 'ended') this.store.pauseJob(job.id, result.reason)
  }

  private async executeJob(job: ScheduledJob): Promise<void> {
    if (job.channel) return this.executeChannelJob(job as ScheduledJob & { channel: ScheduledJobChannel })
    if (job.bot) {
      try {
        this.executeBotJob(job as ScheduledJob & { bot: NonNullable<ScheduledJob['bot']> })
      } finally {
        this.emitUpdated()
      }
      return
    }
    this.emitUpdated()
    const claim = job.runClaim
    const claimToken = claim?.token

    try {
      // `occurrenceKey` is `nextRunAt` for a timed claim; a legacy claim written before it existed falls back to that.
      const occurrenceKey = claim?.occurrenceKey ?? job.nextRunAt
      if (!occurrenceKey) throw new Error('Scheduled job occurrence is missing')
      this.record('begin', (ledger) => ledger.begin({ jobId: job.id, jobName: job.name, occurrenceKey, ...(job.projectId ? { projectId: job.projectId } : {}) }))
      // An agent may not start a slash workflow, however the job reached the store.
      if (job.createdBy && job.prompt.trim().startsWith('/')) {
        if (claimToken && this.store.isRunClaimCurrent(job.id, claimToken)) {
          this.failRun(job, claimToken, 'Agent-created jobs cannot run workflows')
        }
        return
      }
      // A job whose thread is gone (or that an agent made from a thread that is gone) pauses with a reason once, instead of
      // failing on every tick for ever. A person resumes it after choosing another thread.
      const gone = this.goneThread(job)
      if (gone) {
        if (claimToken && this.store.isRunClaimCurrent(job.id, claimToken)) {
          this.failRun(job, claimToken, gone)
          this.store.pauseJob(job.id, gone)
          this.emitUpdated()
        }
        return
      }
      // A saved key the job needs is not stored: the run does not start, ends Incomplete and asks for the key (Needs you).
      const missingKey = this.missingKey(job)
      if (missingKey) {
        if (claimToken && this.store.isRunClaimCurrent(job.id, claimToken)) this.incompleteRun(job, claimToken, missingKey)
        return
      }
      // A webhook delivery fills `{{body...}}` placeholders from its stored body; any other run leaves them as written.
      const rendered = this.promptFor(job, claim)
      if (rendered.error !== undefined) {
        if (claimToken && this.store.isRunClaimCurrent(job.id, claimToken)) {
          this.failRun(job, claimToken, rendered.error)
        }
        return
      }
      const missingPlaceholders = rendered.missing
      const result = await this.runner.runIsolated(rendered.prompt, {
        jobId: job.id,
        occurrenceAt: occurrenceKey,
        occurrenceKey,
        threadId: job.threadId,
        projectId: job.projectId,
        createThread: job.createThread,
        jobName: job.name,
        selection: job.selection,
        ...(job.agent ? { agent: job.agent } : {}),
        workspace: job.workspace,
        permissionMode: job.permissionMode,
        starter: starterOfOccurrence(job, occurrenceKey),
        claim: { threadId: claim?.threadId, runId: claim?.runId },
        resumeWaiting: job.runClaim?.resumedWaiting === true,
        onWorkflowPrepared: (invocationId) => {
          if (!claimToken || !this.store.markWorkflowClaim(job.id, claimToken, invocationId)) {
            throw new Error('Scheduled workflow claim was lost before admission')
          }
        },
        onThreadChosen: (threadId) => {
          if (!claimToken || !this.store.markClaimThread(job.id, claimToken, threadId)) {
            throw new Error('Scheduled claim was lost before its thread was chosen')
          }
          // Known before the turn starts, so the run's own tools (run_report) find it.
          this.record('thread', (ledger) => ledger.update(job.id, occurrenceKey, { threadId }))
        },
        onAdmitted: (runId) => {
          if (!claimToken || !this.store.markOccurrenceAdmitted(job.id, claimToken, runId)) {
            throw new Error('Scheduled claim was lost before its run was recorded')
          }
          this.record('admitted', (ledger) => ledger.update(job.id, occurrenceKey, { engineRunId: runId }))
        },
        onTurn: (turnId) => this.record('turn', (ledger) => ledger.update(job.id, occurrenceKey, { turnId }))
      })

      // After external work: verify claim is still current before any side effects.
      if (!claimToken || !this.store.isRunClaimCurrent(job.id, claimToken)) {
        if (!result.runId && !result.status && !this.store.getJob(job.id)) {
          const error = result.error ?? (result.waiting ? 'Waits for you in its thread' : result.aborted ? 'Stopped' : undefined)
          this.record('finish of a deleted job', (ledger) => ledger.finish({ jobId: job.id, occurrenceKey, failed: Boolean(error), silent: result.silent, ...(error ? { error } : {}) }))
        }
        return
      }

      if (this.lifecycle.stopping) {
        this.interruptOwnedRun(job.id, claimToken, 'Interrupted by profile shutdown; external effects may have occurred')
        return
      }

      // Its thread is running a turn: the occurrence waits behind it, keeps its repeat and starts on a later tick (#404).
      if (result.status === 'busy') {
        this.record('busy', (ledger) => ledger.update(job.id, occurrenceKey, { state: 'queued' }))
        if (this.store.deferBusyClaim(job.id, claimToken, result.threadId ?? job.threadId ?? '')) this.ownedRunClaims.delete(job.id)
        // Look again soon rather than at the next minute, so it follows the running turn closely.
        this.scheduleCatchUp()
        return
      }

      // A turn on a thread: the run record says where it ran and with what.
      const missingDetails: ScheduledRunDetails = missingPlaceholders.length ? { missingPlaceholders } : {}
      const details: ScheduledRunDetails | undefined = result.threadId
        ? {
            threadId: result.threadId,
            ...(result.runId ? { runId: result.runId } : {}),
            ...(result.queueItemId ? { queueItemId: result.queueItemId } : {}),
            ...(result.selection ? { selection: result.selection } : {}),
            ...(result.permissionMode ? { permissionMode: result.permissionMode } : {}),
            ...(job.workspace ? { workspace: job.workspace } : {}),
            ...(result.agent ? { agent: ranAgent(job, result.agent) } : {}),
            ...missingDetails
          }
        : missingPlaceholders.length ? missingDetails : undefined

      if (result.status === 'queued' || result.status === 'replayed') {
        if (result.status === 'queued') this.record('queued', (ledger) => ledger.update(job.id, occurrenceKey, { state: 'queued', ...(result.threadId ? { threadId: result.threadId } : {}), ...(result.runId ? { engineRunId: result.runId } : {}) }))
        // Admitted, not finished: the job is held until its run is terminal.
        if (!this.store.markQueuedOccurrence(job.id, claimToken, result.queueItemId, details)) {
          this.store.markJobRun(job.id, false, undefined, 'The scheduled run was admitted without a recorded run', false, claimToken, undefined, details)
        }
        return
      }

      if (result.error && result.threadId) this.discardOrphanedThread({ jobId: job.id, threadId: result.threadId, runId: result.runId })

      const silent = result.silent || (!result.threadId && isSilentOutput(result.text))
      const writeThread = !silent && !result.transcriptWritten

      if (writeThread && this.threadStore) {
        // The result thread and message are named by the occurrence. A crash after this write and
        // before the occurrence is recorded delivers the same result again on recovery; it then
        // finds both and writes nothing, so one occurrence never appears twice.
        const resultKey = `scheduled-result:${job.id}:${occurrenceKey}`
        // A result that ran on another thread (a workflow's own thread) links to it.
        const ranOn = (target: string) => result.threadId && result.threadId !== target
          ? { scheduledRun: { jobId: job.id, threadId: result.threadId, ...(result.runId ? { runId: result.runId } : {}) } }
          : {}
        const deliver = (threadId: string, content: string): void => {
          this.threadStore!.mutateThreadData(threadId, (current) => current.messages.some((message) => message.id === resultKey) ? {} : ({
            messages: [
              ...current.messages,
              { id: resultKey, role: 'assistant', content, timestamp: new Date().toISOString(), ...ranOn(threadId) }
            ]
          }))
        }
        if (job.createThread) {
          const name = `Scheduled: ${job.name}`.slice(0, 120)
          let thread: { id: string }
          try {
            thread = this.threadStore.ensureExecutionThread(resultKey, name, job.projectId, undefined, { permissionMode: job.permissionMode })
          } catch (error) {
            // A job whose project was removed still keeps its result, on a thread outside any project.
            if (!job.projectId || !/project is unavailable/i.test(error instanceof Error ? error.message : String(error))) throw error
            thread = this.threadStore.ensureExecutionThread(resultKey, name, undefined, undefined, { permissionMode: job.permissionMode })
          }
          deliver(thread.id, result.text)
        } else if (job.threadId) {
          deliver(job.threadId, `[Scheduled: ${job.name}]\n\n${result.text}`)
        }
      }

      const settled = this.store.getJob(job.id)?.runClaim?.settledResult
      const recorded = this.store.markJobRun(
        job.id,
        !result.error && !result.waiting,
        result.text,
        result.error,
        silent,
        claimToken,
        result.waiting ? 'waiting' : undefined,
        details
      )
      if (recorded || !this.store.getJob(job.id)) {
        // The engine's own end wins over the turn's return, as the record does.
        const outcome = settled && settled.status !== 'ok'
          ? settled
          : { status: result.waiting ? 'waiting' as const : result.error ? 'error' as const : 'ok' as const, silent, ...(result.error ? { error: result.error } : {}) }
        this.announceRunEnd(job, occurrenceKey, { ...outcome, ...(result.threadId ? { threadId: result.threadId } : {}) })
      }
      if (silent && result.threadId) this.archivePerRunThread(job.id, result.threadId)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (claimToken && this.store.isRunClaimCurrent(job.id, claimToken)) {
        if (this.lifecycle.stopping) this.interruptOwnedRun(job.id, claimToken, `Interrupted by profile shutdown: ${message}`)
        else this.failRun(job, claimToken, message)
      }
    } finally {
      try {
        if (claimToken && !this.store.isRunClaimCurrent(job.id, claimToken)) {
          this.ownedRunClaims.delete(job.id)
        }
      } catch {
        // Retain ownership; shutdown retries exact-token finalization after the tick.
      }
      this.emitUpdated()
    }
  }

  /** Records a run that stopped before its turn at a missing saved key (Incomplete, "Add key <name>"), and announces it. */
  private incompleteRun(job: ScheduledJob, claimToken: string, key: string): void {
    const occurrenceKey = job.runClaim?.occurrenceKey ?? job.nextRunAt ?? ''
    const text = missingKeyText(key)
    const recorded = this.store.markJobRun(job.id, false, undefined, text, false, claimToken, undefined, { missingKey: key })
    if (recorded || !this.store.getJob(job.id)) this.announceRunEnd(job, occurrenceKey, { status: 'error', error: text }, 'incomplete')
  }

  /** Records a run that failed before or instead of its turn, and announces it. */
  private failRun(job: ScheduledJob, claimToken: string, error: string): void {
    const occurrenceKey = job.runClaim?.occurrenceKey ?? job.nextRunAt ?? ''
    const recorded = this.store.markJobRun(job.id, false, undefined, error, false, claimToken)
    if (recorded || !this.store.getJob(job.id)) this.announceRunEnd(job, occurrenceKey, { status: 'error', error })
  }

  /**
   * Tells listeners how an occurrence ended (`runEnded`), once per occurrence: what the outcome is in the Run contract
   * and whether the job's Tell me lets it notify. A wait (a usage limit, a workflow waiting) has not ended.
   */
  private announceRunEnd(
    job: Pick<ScheduledJob, 'id' | 'name' | 'tellMe' | 'threadId'> & Partial<Pick<ScheduledJob, 'projectId'>>,
    occurrenceKey: string,
    result: { status: ScheduledOccurrenceResult['status']; silent?: boolean; error?: string; threadId?: string; retryAt?: string },
    endedAs?: RunEndState
  ): void {
    const outcome = endedAs ?? occurrenceOutcome(result.status, result.silent)
    // A usage limit holds the run until it resets; it has not ended.
    if (!outcome && result.status === 'waiting') this.record('paused', (ledger) => ledger.update(job.id, occurrenceKey, { state: 'paused_usage', ...(result.retryAt ? { until: result.retryAt } : {}) }))
    if (!outcome) return
    if (this.announced.get(job.id) === occurrenceKey) return
    this.announced.set(job.id, occurrenceKey)
    const failed = outcome === 'failed' || outcome === 'incomplete'
    const threadId = result.threadId ?? job.threadId
    let report: { level?: RunLevel; summary?: string } = {}
    this.record('finish', (ledger) => {
      report = ledger.finish({
        jobId: job.id,
        occurrenceKey,
        jobName: job.name,
        failed,
        silent: outcome === 'nothing_new',
        ...(job.projectId ? { projectId: job.projectId } : {}),
        ...(result.error ? { error: result.error } : {}),
        ...(threadId ? { threadId } : {})
      })
    })
    const event: ScheduledRunEnded = {
      jobId: job.id,
      jobName: job.name,
      outcome,
      notify: tellMeNotifies(tellMeOf(job), outcome, report.level),
      ...(report.level ? { level: report.level } : {}),
      ...(report.summary ? { summary: report.summary } : {}),
      ...(threadId ? { threadId } : {}),
      ...(result.error ? { error: result.error } : {})
    }
    try {
      this.emit('runEnded', event)
    } catch {
      /* a listener never breaks the scheduler */
    }
  }

  private interruptOwnedRun(jobId: string, claimToken: string, reason: string): void {
    const occurrenceKey = this.store.getJob(jobId)?.runClaim?.occurrenceKey
    const interrupted = this.store.interruptRun(jobId, claimToken, reason)
    if (interrupted && occurrenceKey) this.record('interrupted', (ledger) => ledger.finish({ jobId, occurrenceKey, failed: true, error: reason }))
    if (interrupted || !this.store.isRunClaimCurrent(jobId, claimToken)) {
      this.ownedRunClaims.delete(jobId)
      return
    }
    throw new Error(`Scheduled claim remained active after interruption: ${jobId}`)
  }

  private interruptOwnedRuns(reason: string): void {
    const errors: unknown[] = []
    for (const [jobId, claimToken] of [...this.ownedRunClaims]) {
      try { this.interruptOwnedRun(jobId, claimToken, reason) }
      catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'Failed to interrupt scheduled job claims')
  }
}
